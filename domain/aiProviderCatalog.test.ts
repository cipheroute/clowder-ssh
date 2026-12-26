import assert from 'node:assert/strict';
import test from 'node:test';

import { PROVIDER_PRESETS, type AIProviderId } from '../infrastructure/ai/types.ts';
import {
  PROVIDER_CATALOG,
  PROVIDER_CATALOG_BY_ID,
  PROVIDER_CATALOG_CATEGORY_ORDER,
  countProviderCatalogByTab,
  extractProviderDomain,
  filterProviderCatalog,
  groupProviderCatalog,
} from './aiProviderCatalog.ts';

const EXCLUDED_UPSTREAM_SPONSOR_IDS = new Set<AIProviderId>(['hualong', 'zhenapi', 'marucode']);

test('PROVIDER_CATALOG covers every non-sponsor AIProviderId exactly once and hides upstream sponsor presets', () => {
  const presetIds = (Object.keys(PROVIDER_PRESETS) as AIProviderId[])
    .filter((id) => !EXCLUDED_UPSTREAM_SPONSOR_IDS.has(id))
    .sort();
  const catalogIds = PROVIDER_CATALOG.map((entry) => entry.providerId).sort();
  assert.deepEqual(catalogIds, presetIds);
  assert.equal(new Set(catalogIds).size, catalogIds.length);
  for (const sponsorId of EXCLUDED_UPSTREAM_SPONSOR_IDS) {
    assert.equal(PROVIDER_CATALOG_BY_ID[sponsorId], undefined);
  }
});

test('official section leads the grouped catalog with no sponsor category', () => {
  const sections = groupProviderCatalog(PROVIDER_CATALOG);
  assert.equal(sections[0]?.category, 'official');
  assert.deepEqual(
    sections.map((section) => section.category),
    [...PROVIDER_CATALOG_CATEGORY_ORDER],
  );
  assert.equal(
    (PROVIDER_CATALOG_CATEGORY_ORDER as readonly string[]).includes('sponsor'),
    false,
  );
  assert.equal(PROVIDER_CATALOG_BY_ID.openai?.domain, 'api.openai.com');
  assert.equal(PROVIDER_CATALOG_BY_ID.anthropic?.domain, 'api.anthropic.com');
  assert.equal(PROVIDER_CATALOG_BY_ID.google?.domain, 'generativelanguage.googleapis.com');
});

test('filterProviderCatalog matches by alias, domain, localized name, and multi-token query', () => {
  const byAlias = filterProviderCatalog(PROVIDER_CATALOG, 'tongyi', PROVIDER_PRESETS);
  assert.deepEqual(byAlias.map((e) => e.providerId), ['qwen']);

  const byDomain = filterProviderCatalog(PROVIDER_CATALOG, 'openrouter.ai', PROVIDER_PRESETS);
  assert.deepEqual(byDomain.map((e) => e.providerId), ['openrouter']);

  const byLocalized = filterProviderCatalog(
    PROVIDER_CATALOG,
    '自定义',
    PROVIDER_PRESETS,
    (entry) => ({
      displayName: entry.providerId === 'custom' ? '自定义' : PROVIDER_PRESETS[entry.providerId].name,
    }),
  );
  assert.deepEqual(byLocalized.map((e) => e.providerId), ['custom']);

  const multiToken = filterProviderCatalog(PROVIDER_CATALOG, 'anthropic claude', PROVIDER_PRESETS);
  assert.deepEqual(multiToken.map((e) => e.providerId), ['anthropic']);

  const deepseekByDomain = filterProviderCatalog(PROVIDER_CATALOG, 'api.deepseek.com', PROVIDER_PRESETS);
  assert.deepEqual(deepseekByDomain.map((e) => e.providerId), ['deepseek']);
});

test('countProviderCatalogByTab returns accurate per-category and total counts', () => {
  const counts = countProviderCatalogByTab(PROVIDER_CATALOG);
  assert.equal(counts.all, PROVIDER_CATALOG.length);
  assert.equal(counts.official, 3);
  assert.equal(counts.gateway, 2);
  assert.equal(counts.cn, 6);
  assert.equal(counts.local_custom, 2);
});

test('extractProviderDomain preserves non-default port for local hosts', () => {
  assert.equal(extractProviderDomain('http://localhost:11434/v1'), 'localhost:11434');
  assert.equal(extractProviderDomain('https://api.openai.com/v1'), 'api.openai.com');
  assert.equal(extractProviderDomain(''), '');
});
