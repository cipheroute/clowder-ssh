package api

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"

	"github.com/cipheroute/clowder-ssh/server/internal/store"
)

// Risk 3 (docs/clowder/server-design.md 5.4): two key-owners leaving at the
// exact same time must never leave a project without an active key-owner
// holding the current project key. SQLite BEGIN IMMEDIATE serializes the two
// leave transactions so exactly one succeeds and the other gets 409 last_owner.
func TestRisk3SimultaneousOwnerDeparture(t *testing.T) {
	e := newEnv(t)
	alice := e.register("alice", "admin")
	bob := e.register("bob", "user")
	carol := e.register("carol", "user")

	for round := 0; round < 10; round++ {
		p := e.createProject(alice)
		e.addMember(p, bob, "editor")
		e.addMember(p, carol, "editor")
		e.expect(e.do("PATCH", "/v1/projects/"+p+"/members/"+bob.id, alice.token, map[string]string{"role": "owner"}), 204)
		e.expect(e.rotate(alice, p, rotation{from: 1, wraps: []string{alice.id, bob.id, carol.id}}), 200)

		start := make(chan struct{})
		res := make([]resp, 2)
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			res[0] = e.do("DELETE", "/v1/projects/"+p+"/members/"+alice.id, alice.token, nil)
		}()
		go func() {
			defer wg.Done()
			<-start
			res[1] = e.do("DELETE", "/v1/projects/"+p+"/members/"+bob.id, bob.token, nil)
		}()
		close(start)
		wg.Wait()

		okCount, conflictCount := 0, 0
		for _, r := range res {
			switch r.status {
			case 204:
				okCount++
			case 409:
				if r.str("error") != "last_owner" {
					t.Fatalf("round %d: 409 error=%q, want last_owner (%s)", round, r.str("error"), r.raw)
				}
				conflictCount++
			default:
				t.Fatalf("round %d: unexpected status %d: %s", round, r.status, r.raw)
			}
		}
		if okCount != 1 || conflictCount != 1 {
			t.Fatalf("round %d: got %d succeeded and %d last_owner, want 1 and 1", round, okCount, conflictCount)
		}

		var surviving int
		if err := e.st.DB.QueryRow(`SELECT COUNT(*) FROM members m JOIN accounts a ON a.id = m.account_id
			WHERE m.project_id = ? AND m.role = 'owner' AND m.key_owner = 1 AND m.removed_at IS NULL AND a.disabled_at IS NULL
			AND EXISTS (SELECT 1 FROM project_keys k WHERE k.project_id = m.project_id AND k.key_version = 2 AND k.account_id = m.account_id)`, p).Scan(&surviving); err != nil {
			t.Fatal(err)
		}
		if surviving != 1 {
			t.Fatalf("round %d: surviving active key-owners = %d, want 1", round, surviving)
		}
	}
}

// Risk 3: simultaneous leave + demote or mutual removal between two key-owners
// always preserves at least one active key-owner.
func TestRisk3SimultaneousLeaveDemoteAndMutualRemove(t *testing.T) {
	e := newEnv(t)
	alice := e.register("alice", "admin")
	bob := e.register("bob", "user")

	for _, scenario := range []string{"leave_vs_demote", "mutual_remove", "mutual_demote"} {
		t.Run(scenario, func(t *testing.T) {
			for round := 0; round < 6; round++ {
				p := e.createProject(alice)
				e.addMember(p, bob, "owner")
				start := make(chan struct{})
				res := make([]resp, 2)
				var wg sync.WaitGroup
				wg.Add(2)
				go func() {
					defer wg.Done()
					<-start
					switch scenario {
					case "leave_vs_demote":
						res[0] = e.do("DELETE", "/v1/projects/"+p+"/members/"+alice.id, alice.token, nil)
					case "mutual_remove":
						res[0] = e.do("DELETE", "/v1/projects/"+p+"/members/"+bob.id, alice.token, nil)
					case "mutual_demote":
						res[0] = e.do("PATCH", "/v1/projects/"+p+"/members/"+bob.id, alice.token, map[string]string{"role": "editor"})
					}
				}()
				go func() {
					defer wg.Done()
					<-start
					switch scenario {
					case "leave_vs_demote":
						res[1] = e.do("PATCH", "/v1/projects/"+p+"/members/"+bob.id, bob.token, map[string]string{"role": "editor"})
					case "mutual_remove":
						res[1] = e.do("DELETE", "/v1/projects/"+p+"/members/"+alice.id, bob.token, nil)
					case "mutual_demote":
						res[1] = e.do("PATCH", "/v1/projects/"+p+"/members/"+alice.id, bob.token, map[string]string{"role": "editor"})
					}
				}()
				close(start)
				wg.Wait()

				succeeded := 0
				for _, r := range res {
					if r.status == 204 {
						succeeded++
					} else if r.status != 409 && r.status != 403 {
						t.Fatalf("round %d: unexpected status %d: %s", round, r.status, r.raw)
					}
				}
				if succeeded != 1 {
					t.Fatalf("round %d: %d succeeded (statuses %d, %d), want exactly 1", round, succeeded, res[0].status, res[1].status)
				}
				var owners int
				e.st.DB.QueryRow(`SELECT COUNT(*) FROM members WHERE project_id = ? AND role = 'owner' AND key_owner = 1 AND removed_at IS NULL`, p).Scan(&owners)
				if owners != 1 {
					t.Fatalf("round %d: remaining key-owners = %d, want 1", round, owners)
				}
			}
		})
	}
}

// Risk 3 + B5 U5/NEW-1: two key-owners plus a promoted-but-unrotated owner
// Carol. Even if both key-owners leave simultaneously, Carol alone is NOT enough
// to keep the project rotatable: one key-owner is refused with 409 last_owner
// (reason: last_key_owner). Carol cannot remove/demote/rotate until named in
// the key, but Carol CAN leave herself.
func TestRisk3UnrotatedOwnerDoesNotSatisfyKeyOwnerGuard(t *testing.T) {
	e := newEnv(t)
	alice := e.register("alice", "admin")
	bob := e.register("bob", "user")
	carol := e.register("carol", "user")
	dave := e.register("dave", "user")

	p := e.createProject(alice)
	e.addMember(p, bob, "owner")
	e.addMember(p, carol, "editor")
	e.addMember(p, dave, "editor")
	// Promote carol to owner without rotating the key.
	e.expect(e.do("PATCH", "/v1/projects/"+p+"/members/"+carol.id, alice.token, map[string]string{"role": "owner"}), 204)

	// Carol is an owner by role, not yet a key-owner.
	mem := e.expect(e.do("GET", "/v1/projects/"+p+"/members", alice.token, nil), 200)
	byID := map[string]map[string]any{}
	for _, x := range mem.body["members"].([]any) {
		m := x.(map[string]any)
		byID[m["accountId"].(string)] = m
	}
	if byID[alice.id]["keyOwner"] != true || byID[bob.id]["keyOwner"] != true || byID[carol.id]["keyOwner"] != false {
		t.Fatalf("unexpected keyOwner flags: %s", mem.raw)
	}

	// Carol (not a key-owner) cannot manage members, invites, delete the project, or rotate the key.
	aliceInv := e.invite(alice, p, "viewer")
	e.expect(e.do("DELETE", "/v1/projects/"+p+"/members/"+dave.id, carol.token, nil), 403, "not_key_owner")
	e.expect(e.do("PATCH", "/v1/projects/"+p+"/members/"+dave.id, carol.token, map[string]string{"role": "viewer"}), 403, "not_key_owner")
	e.expect(e.rotate(carol, p, rotation{from: 1, wraps: []string{alice.id, bob.id, carol.id, dave.id}}), 403, "not_key_owner")
	e.expect(e.do("POST", "/v1/projects/"+p+"/invites", carol.token, map[string]any{
		"role": "viewer", "tokenHash": rb(32), "keyVersion": 1, "keyBlobEnc": rb(120),
	}), 403, "not_key_owner")
	e.expect(e.do("DELETE", "/v1/projects/"+p+"/invites/"+aliceInv.id, carol.token, nil), 403, "not_key_owner")
	e.expect(e.do("DELETE", "/v1/projects/"+p, carol.token, nil), 403, "not_key_owner")
	// Project and Alice's invite remain intact after Carol's rejected attempts.
	e.expect(e.do("GET", "/v1/projects/"+p, alice.token, nil), 200)
	e.expect(e.do("DELETE", "/v1/projects/"+p+"/invites/"+aliceInv.id, alice.token, nil), 204)

	// Alice and Bob try to leave simultaneously while Carol is still unrotated.
	start := make(chan struct{})
	res := make([]resp, 2)
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		<-start
		res[0] = e.do("DELETE", "/v1/projects/"+p+"/members/"+alice.id, alice.token, nil)
	}()
	go func() {
		defer wg.Done()
		<-start
		res[1] = e.do("DELETE", "/v1/projects/"+p+"/members/"+bob.id, bob.token, nil)
	}()
	close(start)
	wg.Wait()

	var survivor *user
	refused := 0
	for i, r := range res {
		if r.status == 409 {
			if r.str("error") != "last_owner" || r.str("reason") != "last_key_owner" {
				t.Fatalf("refusal %d: want last_owner/last_key_owner, got %s", i, r.raw)
			}
			refused++
			if i == 0 {
				survivor = alice
			} else {
				survivor = bob
			}
		} else if r.status != 204 {
			t.Fatalf("unexpected status %d: %s", r.status, r.raw)
		}
	}
	if refused != 1 || survivor == nil {
		t.Fatalf("expected 1 refusal and 1 survivor, got %d (%v, %v)", refused, res[0].status, res[1].status)
	}

	// Survivor still cannot demote themselves while Carol is unrotated.
	r := e.expect(e.do("PATCH", "/v1/projects/"+p+"/members/"+survivor.id, survivor.token, map[string]string{"role": "editor"}), 409, "last_owner")
	if r.str("reason") != "last_key_owner" {
		t.Fatalf("demote refusal missing last_key_owner reason: %s", r.raw)
	}

	// Unrotated owner Carol CAN still leave herself.
	e.expect(e.do("DELETE", "/v1/projects/"+p+"/members/"+carol.id, carol.token, nil), 204)
}

// Risk 3: an owner who does not hold a wrap of the current key (or was
// explicitly excluded from keyOwners during rotate) cannot satisfy the
// last-key-owner guard.
func TestRisk3ExplicitKeyOwnersAndMissingWrap(t *testing.T) {
	e := newEnv(t)
	alice := e.register("alice", "admin")
	bob := e.register("bob", "user")
	carol := e.register("carol", "user")
	p := e.createProject(alice)
	e.addMember(p, bob, "editor")
	e.addMember(p, carol, "editor")
	e.expect(e.do("PATCH", "/v1/projects/"+p+"/members/"+bob.id, alice.token, map[string]string{"role": "owner"}), 204)

	rotateWith := func(from int, wraps []string, keyOwners []string) resp {
		epoch := e.membersEpoch(alice, p)
		w := []any{}
		for _, id := range wraps {
			w = append(w, map[string]any{"accountId": id, "wrappedKey": rb(80)})
		}
		return e.do("POST", "/v1/projects/"+p+"/rotate", alice.token, map[string]any{
			"fromKeyVersion": from,
			"membersEpoch":   epoch,
			"metaEnc":        rb(80),
			"wraps":          w,
			"keyOwners":      keyOwners,
			"items":          []any{},
		})
	}

	// Invalid keyOwners rejected cleanly.
	e.expect(rotateWith(1, []string{alice.id, bob.id, carol.id}, []string{alice.id, carol.id}), 400) // carol is editor
	e.expect(rotateWith(1, []string{alice.id, carol.id}, []string{alice.id, bob.id}), 400)           // bob has no wrap
	e.expect(rotateWith(1, []string{alice.id, bob.id}, []string{bob.id}), 400)                       // caller missing
	e.expect(rotateWith(1, []string{alice.id, bob.id}, []string{alice.id, alice.id}), 400)           // duplicate

	// Rotate to v2 keeping ONLY alice as keyOwner (e.g. normal rotation without promoting bob in key).
	e.expect(rotateWith(1, []string{alice.id, bob.id, carol.id}, []string{alice.id}), 200)
	// Alice is still the sole key-owner, so she cannot leave yet.
	r := e.expect(e.do("DELETE", "/v1/projects/"+p+"/members/"+alice.id, alice.token, nil), 409, "last_owner")
	if r.str("reason") != "last_key_owner" {
		t.Fatalf("expected last_key_owner reason: %s", r.raw)
	}

	// Rotate to v3 explicitly naming both alice and bob as keyOwners.
	e.expect(rotateWith(2, []string{alice.id, bob.id, carol.id}, []string{alice.id, bob.id}), 200)
	// If bob somehow lacks the current wrap (v3), alice still cannot leave.
	if _, err := e.st.DB.Exec(`DELETE FROM project_keys WHERE project_id = ? AND key_version = 3 AND account_id = ?`, p, bob.id); err != nil {
		t.Fatal(err)
	}
	e.expect(e.do("DELETE", "/v1/projects/"+p+"/members/"+alice.id, alice.token, nil), 409, "last_owner")

	// Restore bob's wrap for v3 -> now alice can leave, and bob can rotate to v4.
	e.expect(e.do("PUT", "/v1/projects/"+p+"/members/me/key", bob.token, map[string]any{"keyVersion": 3, "wrappedKey": rb(80)}), 204)
	e.expect(e.do("DELETE", "/v1/projects/"+p+"/members/"+alice.id, alice.token, nil), 204)
	e.expect(e.rotate(bob, p, rotation{from: 3, wraps: []string{bob.id, carol.id}}), 200)
}

// Risk 3: CLI users disable also refuses disabling the last active key-owner
// when the only other owner is unrotated (unless --force is passed).
func TestRisk3DisableLastKeyOwnerRefusedWithoutForce(t *testing.T) {
	e := newEnv(t)
	alice := e.register("alice", "admin")
	bob := e.register("bob", "user")
	p := e.createProject(alice)
	e.addMember(p, bob, "editor")
	e.expect(e.do("PATCH", "/v1/projects/"+p+"/members/"+bob.id, alice.token, map[string]string{"role": "owner"}), 204)

	if err := e.st.DisableAccount(context.Background(), "alice", false); !errors.Is(err, store.ErrLastOwner) {
		t.Fatalf("disabling sole key-owner while bob is unrotated: %v, want ErrLastOwner", err)
	}
	// After rotating bob into the key, disabling alice succeeds cleanly.
	e.expect(e.rotate(alice, p, rotation{from: 1, wraps: []string{alice.id, bob.id}}), 200)
	if err := e.st.DisableAccount(context.Background(), "alice", false); err != nil {
		t.Fatalf("disabling alice after bob became key-owner: %v", err)
	}
	// Invite accepted with role=owner starts with key_owner=0 too.
	carol := e.register("carol", "user")
	e.expect(e.accept(carol, e.invite(bob, p, "owner")), 200)
	e.expect(e.do("PUT", "/v1/projects/"+p+"/members/me/key", carol.token, map[string]any{"keyVersion": 2, "wrappedKey": rb(80)}), 204)
	if err := e.st.DisableAccount(context.Background(), "bob", false); !errors.Is(err, store.ErrLastOwner) {
		t.Fatalf("disabling bob when carol only joined via invite: %v, want ErrLastOwner", err)
	}
	_ = fmt.Sprint
}

// Once an unrotated owner is named as a key-owner via rotation, they can
// create invites, revoke invites, and delete the project.
func TestKeyOwnerCanManageInvitesAndDeleteProjectAfterRotation(t *testing.T) {
	e := newEnv(t)
	alice := e.register("alice", "admin")
	bob := e.register("bob", "user")
	p := e.createProject(alice)
	e.addMember(p, bob, "editor")
	e.expect(e.do("PATCH", "/v1/projects/"+p+"/members/"+bob.id, alice.token, map[string]string{"role": "owner"}), 204)

	invByAlice := e.invite(alice, p, "viewer")
	e.expect(e.do("POST", "/v1/projects/"+p+"/invites", bob.token, map[string]any{
		"role": "viewer", "tokenHash": rb(32), "keyVersion": 1, "keyBlobEnc": rb(120),
	}), 403, "not_key_owner")
	e.expect(e.do("DELETE", "/v1/projects/"+p+"/invites/"+invByAlice.id, bob.token, nil), 403, "not_key_owner")
	e.expect(e.do("DELETE", "/v1/projects/"+p, bob.token, nil), 403, "not_key_owner")

	// Rotate naming bob as a key-owner.
	e.expect(e.rotate(alice, p, rotation{from: 1, wraps: []string{alice.id, bob.id}}), 200)
	invByBob := e.invite(bob, p, "viewer")
	e.expect(e.do("DELETE", "/v1/projects/"+p+"/invites/"+invByBob.id, bob.token, nil), 204)
	e.expect(e.do("DELETE", "/v1/projects/"+p, bob.token, nil), 204)
	e.expect(e.do("GET", "/v1/projects/"+p, alice.token, nil), 404)
}
