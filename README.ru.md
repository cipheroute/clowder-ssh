<div align="center">

<img src="public/clowder-logo.png" alt="Clowder" width="128" height="128" />

<h1>Clowder</h1>

<p>
  <strong>Бесплатный SSH и SFTP клиент с открытым кодом, сквозным шифрованием и командной синхронизацией через GitHub или свой VPS в 1 клик.</strong>
</p>

<p>
  <a href="https://github.com/cipheroute/clowder-ssh/releases/latest"><img src="https://img.shields.io/badge/Version-2.0.0-18181b?style=flat-square&amp;labelColor=09090b&amp;logo=github&amp;logoColor=e4e4e7" alt="Версия 2.0.0" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-GPL--3.0-18181b?style=flat-square&amp;labelColor=09090b" alt="Лицензия GPL-3.0" /></a>
  <a href="#quick-start"><img src="https://img.shields.io/badge/Platforms-macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-18181b?style=flat-square&amp;labelColor=09090b" alt="Платформы: macOS, Windows, Linux" /></a>
  <a href="#security"><img src="https://img.shields.io/badge/Crypto-E2E%20AES--256--GCM-065f46?style=flat-square&amp;labelColor=09090b" alt="Шифрование: E2E AES-256-GCM" /></a>
  <a href="#automated-verification"><img src="https://img.shields.io/badge/Verified-10%2C800%20Property%20Proofs-065f46?style=flat-square&amp;labelColor=09090b" alt="Проверено: 10 800 property-испытаний" /></a>
</p>

<p>
  <a href="#features">Возможности</a> &nbsp;·&nbsp;
  <a href="#3-tier-sync">Синхронизация</a> &nbsp;·&nbsp;
  <a href="#comparison">Сравнение</a> &nbsp;·&nbsp;
  <a href="#security">Безопасность</a> &nbsp;·&nbsp;
  <a href="#quick-start">Быстрый старт</a> &nbsp;·&nbsp;
  <a href="README.md">English</a>
</p>

<br />

<img src="docs/assets/hero-workspace.png" alt="Рабочее окно Clowder в тёмной теме с личными и командными SSH-хостами" width="100%" />

<p><sub>Личные серверы и общие проекты команды в одном окне. Всё шифруется на устройстве до отправки в сеть.</sub></p>

</div>

<table>
  <tr>
    <td width="33.3%" valign="top">
      <strong>Командная синхронизация без сервера</strong><br />
      Приватный репозиторий GitHub в 1 клик с ролями <code>Lead</code>, <code>Editor</code> и <code>View Only</code>, либо развёртка своего Go-сервера по SSH.
    </td>
    <td width="33.3%" valign="top">
      <strong>Сквозное шифрование</strong><br />
      Поэлементный <code>AES-256-GCM</code>, обёртки <code>X25519</code> и подписи <code>Ed25519</code> работают только в основном процессе Electron. Проверено на 10 800 испытаниях.
    </td>
    <td width="33.3%" valign="top">
      <strong>Готов к повседневной работе</strong><br />
      Разделяемые WebGL-терминалы, двухпанельный SFTP с редактором Monaco, встроенный ИИ-агент и нативный тайлинг в Linux (<code>380×320</code>, без рамки, Secret Service).
    </td>
  </tr>
</table>

---

<a id="3-tier-sync"></a>
## Зачем Clowder

В большинстве SSH-клиентов выбор сводится к двум вариантам: платить за каждого участника в закрытом облаке или поднимать сервер синхронизации вручную. Clowder разделяет личное хранилище и общие проекты команды, предлагая три способа сквозной зашифрованной синхронизации прямо из настольного приложения.

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/assets/sync-wizard.png" alt="Мастер настройки синхронизации Clowder" width="100%" />
      <p><strong>1. Трёхуровневый мастер синхронизации</strong><br />Приватный репозиторий GitHub в 1 клик, авторазвёртка своего VPS по SSH или любой облачный бакет (S3, B2, WebDAV).</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/assets/github-members.png" alt="Участники, роли и история коммитов GitHub-проекта" width="100%" />
      <p><strong>2. Роли GitHub и история коммитов</strong><br />Права <code>Lead / Admin</code>, <code>Editor</code> и <code>View Only</code> на уровне GitHub, плюс просмотр истории и откат к любому снимку.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/assets/vps-deploy.png" alt="Мастер развёртки clowder-server на VPS по SSH" width="100%" />
      <p><strong>3. Развёртка на свой VPS по SSH в 1 клик</strong><br />Статический бинарник Go + SQLite + Caddy с автоматическим бесплатным HTTPS на <code>&lt;ip&gt;.sslip.io</code> и проверкой сервера до старта.</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/assets/sync-categories.png" alt="Панель выбора категорий синхронизации проекта" width="100%" />
      <p><strong>4. Выбираемые категории проекта</strong><br />Семь независимых переключателей на каждом устройстве: отключение категории не стирает данные у коллег, а личные API-ключи ИИ никогда не уходят в сеть.</p>
    </td>
  </tr>
</table>

### Уровень 1: приватный репозиторий GitHub в 1 клик (по умолчанию)

Бесплатная синхронизация для команды и личного хранилища без покупки и настройки сервера.

- **Вход через GitHub Device Flow (RFC 8628) или Fine-grained PAT:** вход в 1 клик по одноразовому коду в браузере (для автосоздания приватных репозиториев GitHub OAuth требует scope `repo`; токен хранится только локально в `safeStorage` без сервера Clowder) **либо** вход по **Fine-grained Personal Access Token**, выписанному строго на один заранее созданный приватный репозиторий (`Contents: Read and write`).
- **Автосоздание приватных хранилищ:** Clowder сам создаёт приватный репозиторий под проект (или `clowder-personal-vault` для личных хостов) и раскладывает зашифрованные конверты элементов в `.clowder/`.
- **Роли на базе прав GitHub:** права коллабораторов напрямую задают доступ в приложении. **Lead / Admin** (`admin`) приглашает и удаляет участников, меняет роли, вращает ключи и откатывает снимки. **Editor** (`write`) отправляет изменения и может восстанавливать прошлые коммиты. **View Only** (`read`) подключается к общим серверам без права записи, а любые попытки отправки блокируются и в клиенте, и на стороне GitHub.
- **История и откат:** каждая отправка ложится отдельным Git-коммитом. Из настроек проекта можно открыть список коммитов и восстановить нужное состояние.
- **Смена ключа при удалении участника:** при исключении коллеги доступ к репозиторию отзывается, ключ проекта вращается (`vN` -> `v(N+1)`) без обёртки для удалённого пользователя, а владелец получает список паролей и SSH-ключей, которые стоит обновить на самих серверах.

### Уровень 2: собственный сервер на VPS по SSH в 1 клик

Полная автономность на вашем Linux-сервере, мгновенная доставка изменений по SSE и серверный журнал аудита.

- **Встроенный мастер по SSH:** выберите сохранённый хост из хранилища или введите адрес вручную. Clowder поставит `clowder-server` (один статический бинарник Go + SQLite + Caddy) на Ubuntu 22.04/24.04 или Debian 12/13 (`amd64` / `arm64`).
- **HTTPS без покупки домена:** для публичных IPv4 доступен автоматический бесплатный домен `<ip>.sslip.io` (частные адреса RFC 1918 отклоняются), либо свой домен с сертификатом Let's Encrypt.
- **Защита при установке:** мастер проверяет ОС, архитектуру, `systemd` и свободные порты `80`/`443` до старта, экранирует все аргументы по POSIX, передаёт пароль `sudo` строго через `stdin`, сверяет подпись Ed25519 у релизов, вырезает секреты из логов и не даёт закрыть окно, пока вы не сохраните 128-битный код восстановления.
- **Эксплуатация из коробки:** изоляция через systemd, ночные резервные копии с выгрузкой в S3/B2, восстановление ревизий по отдельным элементам и диагностика `install.sh doctor --json`. Подробности описаны в [server/README.md](server/README.md).

### Уровень 3: любой облачный бакет

Если в команде уже используется объектное хранилище, подключайте **Amazon S3**, **Backblaze B2**, **WebDAV**, **Google Drive** или **OneDrive** с полным сквозным шифрованием на клиенте.

---

<a id="features"></a>
## Возможности

### Выбираемые категории синхронизации проекта

В любом проекте (GitHub, свой VPS или облачный бакет) каждый участник сам выбирает, какие разделы загружать и отправлять на своём устройстве:

| Категория | Что входит | По умолчанию |
| :--- | :--- | :--- |
| **Хосты и подгруппы** (`hosts`) | Серверы, дерево подгрупп и настройки групп | Всегда включено |
| **Ключи, учётки и прокси** (`credentials`) | SSH-ключи, учётные записи, jump-хосты и профили прокси | Включено |
| **Общие скрипты** (`snippets`) | Пакеты сниппетов и скрипты автоматизации проекта | Переключатель |
| **Заметки проекта** (`notes`) | Markdown-заметки и папки с документацией | Переключатель |
| **Проброс портов** (`portForwarding`) | Локальные, удалённые и SOCKS-туннели для хостов проекта | Переключатель |
| **Известные хосты** (`knownHosts`) | Отпечатки SSH-ключей серверов проекта | Переключатель |
| **Закладки SFTP** (`sftpBookmarks`) | Сохранённые удалённые каталоги на хостах проекта | Переключатель |
| **Правила безопасности ИИ** (`aiRules`) | Запрещённые команды, быстрые промпты и права ИИ по хостам | Переключатель |

> [!IMPORTANT]
> **Две жёсткие гарантии безопасности:**
> 1. **Выключение категории у себя не удаляет данные у команды.** Снятый переключатель просто останавливает обмен по этому разделу на текущем устройстве и никогда не генерирует удаления или надгробия. Настраивать локальный набор категорий могут даже участники с ролью `View Only`.
> 2. **Личные API-ключи ИИ никогда не попадают в синхронизацию.** Фильтр категории `aiRules` пропускает по белому списку только блоклист команд, быстрые промпты и права по хостам, вырезая провайдеров, API-ключи, токены и настройки веб-поиска ещё до шифрования. Скрипты проекта с флагом «на всех хостах» запускаются строго на серверах этого проекта.

### Нативная работа в тайлинговых оконных менеджерах Linux

Clowder изначально адаптирован под тайлинг на Wayland и X11:

- **Автоопределение окружения:** распознаёт **Hyprland**, **Sway**, **i3**, **Niri**, **River** и **BSPWM** (а также `dwl`, `awesome`, `qtile`, `xmonad` или явный флаг `CLOWDER_HIDE_WINDOW_CONTROLS=1`).
- **Компактные плитки без лишней рамки:** снижает минимальный размер окна до `380×320` и убирает лишние кнопки управления окном из шапки.
- **Автоподключение Secret Service:** проверяет наличие `org.freedesktop.secrets` (`gnome-libsecret`) в минимальных сессиях без полноценного DE, чтобы локальные пароли шифровались через системную связку ключей, а не оставались в базовом хранилище.

### Полноценный SSH и SFTP клиент

- **Терминал:** `xterm.js` с WebGL-рендером, горизонтальное и вертикальное деление на панели, вкладки, восстановление сессий, подсветка ключевых слов и вывод картинок в терминале (Kitty, SIXEL, iTerm).
- **Протоколы:** SSH, Mosh, Eternal Terminal (ET), Telnet, Serial и локальная консоль, цепочки jump-хостов и проброс портов.
- **Двухпанельный SFTP и редактор:** перенос файлов перетаскиванием, закладки каталогов и встроенный редактор Monaco для правки конфигов прямо на сервере.
- **Встроенный ИИ-агент:** диагностика одного или нескольких серверов через вашего провайдера или локальную CLI-модель с соблюдением командных правил безопасности.

<p align="center">
  <img src="public/distro/ubuntu.svg" width="28" height="28" alt="Ubuntu" title="Ubuntu" />&nbsp;&nbsp;
  <img src="public/distro/debian.svg" width="28" height="28" alt="Debian" title="Debian" />&nbsp;&nbsp;
  <img src="public/distro/arch.svg" width="28" height="28" alt="Arch Linux" title="Arch Linux" />&nbsp;&nbsp;
  <img src="public/distro/fedora.svg" width="28" height="28" alt="Fedora" title="Fedora" />&nbsp;&nbsp;
  <img src="public/distro/alpine.svg" width="28" height="28" alt="Alpine Linux" title="Alpine Linux" />&nbsp;&nbsp;
  <img src="public/distro/rocky.svg" width="28" height="28" alt="Rocky Linux" title="Rocky Linux" />&nbsp;&nbsp;
  <img src="public/distro/almalinux.svg" width="28" height="28" alt="AlmaLinux" title="AlmaLinux" />&nbsp;&nbsp;
  <img src="public/distro/redhat.svg" width="28" height="28" alt="Red Hat" title="Red Hat" />&nbsp;&nbsp;
  <img src="public/distro/centos.svg" width="28" height="28" alt="CentOS" title="CentOS" />&nbsp;&nbsp;
  <img src="public/distro/opensuse.svg" width="28" height="28" alt="openSUSE" title="openSUSE" />&nbsp;&nbsp;
  <img src="public/distro/amazon.svg" width="28" height="28" alt="Amazon Linux" title="Amazon Linux" />&nbsp;&nbsp;
  <img src="public/distro/oracle.svg" width="28" height="28" alt="Oracle Linux" title="Oracle Linux" />&nbsp;&nbsp;
  <img src="public/distro/kali.svg" width="28" height="28" alt="Kali Linux" title="Kali Linux" />&nbsp;&nbsp;
  <img src="public/distro/freebsd.svg" width="28" height="28" alt="FreeBSD" title="FreeBSD" />
</p>

---

<a id="comparison"></a>
## Сравнение

| Параметр | **Clowder** | Termius Team | Termix | XPipe |
| :--- | :--- | :--- | :--- | :--- |
| **Цена** | **Бесплатно (GPL-3.0)** | Платно за участника | Бесплатно (self-hosted) | Freemium / Платно |
| **Сквозное E2E шифрование** | **AES-256-GCM + X25519 + Ed25519** | Да | На сервере / опционально | Зависит от хранилища / Git |
| **Работа без своего сервера** | **Да (GitHub Private Repo / бакеты)** | Да (SaaS) | Нет (только свой сервер) | Да (локально / Git) |
| **Роли участников** | **Lead / Editor / View Only** | На платных тарифах | Да | Через права Git-репозитория |
| **Развёртка VPS в 1 клик** | **Встроенный мастер SSH + Caddy** | Нет | Нет (ручная установка) | Нет |
| **Выбор категорий синхронизации** | **8 категорий на проект** | Только выбор хранилищ | Нет | Наборы подключений |
| **Встроенный ИИ-агент** | **Свой провайдер или локальный CLI** | Платная опция | Нет | Нет |
| **Нативный десктоп** | **macOS · Windows · Linux (+ тайлинг)** | Десктоп + мобильные | Веб + десктоп | Десктоп |

---

<a id="security"></a>
## Архитектура и сквозная безопасность

Вся криптография выполняется в основном процессе Electron на встроенном модуле `node:crypto` (а для серверных аккаунтов дополнительно работает `Argon2id` в отдельном воркере). Открытые пароли, приватные ключи и OAuth-токены никогда не покидают локальную границу без шифрования.

```mermaid
flowchart LR
    subgraph Local["Локальное устройство (Electron Main Process: граница шифрования)"]
        direction TB
        Vault["Данные хранилища (Хосты · Ключи · Скрипты · Заметки · Правила ИИ)"]
        Sanitizer["Фильтр категорий и очистка секретов ИИ"]
        Crypto["Криптодвижок (AES-256-GCM · X25519 · Ed25519 · Пины ключей)"]
        Keychain["Системная связка (safeStorage · Keychain · DPAPI · libsecret)"]

        Vault --> Sanitizer
        Sanitizer --> Crypto
        Keychain -.->|"Локальные секреты и OAuth-токен"| Crypto
    end

    subgraph Remote["Зашифрованные бэкенды (только шифротекст)"]
        direction TB
        GH["Уровень 1: Приватный репозиторий GitHub (.clowder/*.enc + история Git)"]
        VPS["Уровень 2: Свой clowder-server (Go + SQLite + Caddy + SSE)"]
        Bucket["Уровень 3: Облачный бакет (S3 · B2 · WebDAV · Drive · OneDrive)"]
    end

    Crypto -->|"Шифротекст + AAD + подписанные обёртки ключей"| GH
    Crypto -->|"Шифротекст + AAD + подписанные обёртки ключей"| VPS
    Crypto -->|"Зашифрованный контейнер"| Bucket

    classDef local fill:#18181b,stroke:#52525b,color:#fafafa
    classDef crypto fill:#064e3b,stroke:#10b981,color:#ecfdf5
    classDef remote fill:#111827,stroke:#3b82f6,color:#f3f4f6
    class Vault,Sanitizer,Keychain local
    class Crypto crypto
    class GH,VPS,Bucket remote
    style Local fill:transparent,stroke:#52525b,stroke-dasharray:5 5
    style Remote fill:transparent,stroke:#52525b,stroke-dasharray:5 5
```

- **Аутентифицированное шифрование каждого элемента:** каждый объект, надгробие и блок метаданных шифруются алгоритмом `AES-256-GCM` со случайным 96-битным nonce и привязкой AAD к `projectId`, `itemId`, ревизии и `keyVersion`. Изменение одного бита в шифротексте, векторе инициализации, теге или метаданных срывает проверку подлинности.
- **Индивидуальные подписанные обёртки ключей:** ключ проекта оборачивается отдельно для каждого участника по схеме `X25519` + `HKDF-SHA256` + `AES-256-GCM` и подписывается ключом `Ed25519` владельца.
- **Защита от отката ключей:** устройство запоминает необратимые пины `HKDF-SHA256` и монотонный счётчик `keyVersion`, пресекая подмену (`project_key_changed`) и откат на старую версию ключа (`project_key_rollback`).
- **Полное описание криптографии:** читайте [docs/sync-and-security.md](docs/sync-and-security.md) и [SECURITY.md](SECURITY.md).

<details>
<summary>Структура зашифрованного GitHub-репозитория (<code>.clowder/</code>)</summary>

```text
.clowder/
├── meta.enc                     # Зашифрованные AES-256-GCM метаданные проекта и ключи владельцев
├── members.json                 # Только публичный каталог (логины GitHub, роли, X25519/Ed25519 pubkey)
├── key_wraps/
│   ├── alice.enc                # Ключ проекта, обёрнутый для @alice (X25519 + HKDF-SHA256 + подпись Ed25519)
│   └── bob.enc                  # Ключ проекта, обёрнутый для @bob
├── items/
│   └── <item-id>.enc            # Шифротекст элемента с привязкой AAD (projectId|itemId|rev|keyVer)
└── tombstones/
    └── <item-id>.enc            # Зашифрованные маркеры удаления (не создаются для отключённых категорий)
```

</details>

<a id="automated-verification"></a>
### Автоматическая верификация

Корректность синхронизации, криптографии и SSH-установщика проверяется детерминированным набором автоматических тестов:

| Набор проверок | Что доказывает | Итог |
| :--- | :--- | :--- |
| **Property-based доказательства (`fast-check`)** | 25 инвариантов: изоляция личных данных и API-ключей ИИ, запрет удалений для отключённых категорий, алгебра слияния CRDT (коммутативность, ассоциативность, идемпотентность), отбраковка битого AEAD/AAD, прямая секретность при ротации, защита от отката пинов, POSIX-экранирование команд, отсечка RFC 1918 для `sslip.io` и очистка секретов в логах | **25 / 25 инвариантов · 10 800 испытаний** |
| **Headless E2E в Electron (3 профиля + PAT)** | Настоящий Electron 42 с изолированными профилями (`Lead`, `Editor`, `View Only`, `PAT`): Device Flow, вход по Fine-grained PAT и существующий репозиторий, ноль открытого текста в сети, локальное отключение категорий, блокировка записи у наблюдателя, удаление участника с ротацией `v1 -> v2` и защита от отката | **14 / 14 сценариев** |
| **E2E сервера VPS на Go** | Собранный бинарник `clowder-server` + `server/install.sh` в песочнице: preflight, `--domain-auto-sslip`, чистота логов, `status`/`doctor --json`, лимит 256 KiB на элемент, откат ревизий и защита последнего владельца ключа при параллельных запросах | **9 / 9 сценариев** |
| **Тесты Go-сервера с `-race`** | `go test -race -count=1 ./...` по всем 7 пакетам сервера (`api`, `store`, `doctor`, `release`, `s3`, `installtest`, `cmd`) | **7 / 7 пакетов** |
| **Юнит-, компонентные и i18n-тесты** | Контракты IPC-мостов, JSDOM-тесты интерфейса, тайлинговые WM и Secret Service, паритет ключей EN/RU, ESLint | **835 тестов · 0 ошибок линтера** |

---

<a id="quick-start"></a>
## Быстрый старт

### 1. Установка

Скачайте сборку для своей ОС со страницы [GitHub Releases](https://github.com/cipheroute/clowder-ssh/releases/latest):

| Платформа | Пакеты в релизе | Архитектура |
| :--- | :--- | :--- |
| **macOS** | `.dmg`, `.zip` (ad-hoc подпись) | Apple Silicon (`arm64`) |
| **Windows** | Установщик NSIS `.exe` | `x64` |
| **Linux** | `AppImage`, `.tar.gz` | `x64` |

Остальные варианты (macOS на Intel, Linux `arm64`, пакеты `.deb` / `.rpm` / `.pacman`, portable-версия для Windows) собираются из исходников командами `npm run pack:*`.

> [!NOTE]
> **О неподписанных сборках:** релизы не проходят нотаризацию Apple Developer ID и не подписаны коммерческим сертификатом Windows.
> - **macOS:** при первом запуске откройте `Clowder.app` через правый клик → **Открыть** или один раз снимите флаг карантина: `xattr -cr /Applications/Clowder.app`.
> - **Windows:** в окне SmartScreen при первом запуске нажмите **Подробнее → Выполнить в любом случае**.
> - **Linux (Hyprland / Sway / i3 / Niri):** убедитесь, что запущен сервис хранения ключей (например, `gnome-keyring`), чтобы локальные секреты шифровались через `safeStorage`.
>
> Подробные инструкции по платформам собраны в [docs/build-and-install.md](docs/build-and-install.md).

### 2. Настройка GitHub-синхронизации за 1 клик (OAuth или Fine-grained PAT)

1. Откройте **Настройки → Синхронизация и облако → Проекты** (или нажмите кнопку синхронизации Clowder в верхней панели — настройки открываются прямо в главном окне).
2. Выберите **Приватный репозиторий GitHub** и войдите удобным способом:
   - **GitHub OAuth в 1 клик (Device Flow):** нажмите **Войти через GitHub**, подтвердите одноразовый код в браузере и создайте проект, личное хранилище или подключите существующий приватный репозиторий.
   - **Fine-grained PAT (1 репозиторий, минимальные права):** нажмите **Войти по Fine-grained PAT (1 репозиторий)**, вставьте токен с доступом строго к одному заранее созданному приватному репозиторию (`Contents: Read and write`) и выберите **Подключить существующий приватный репозиторий**.

> [!TIP]
> **Своё приложение GitHub OAuth:** в Clowder уже встроен публичный Client ID по умолчанию. Если вы собираете клиент из исходников или используете OAuth-приложение своей компании (с включённым Device Flow, без `client_secret`), задайте его при сборке или передайте через переменную окружения:
> ```bash
> CLOWDER_GITHUB_OAUTH_CLIENT_ID=<ваш_client_id> clowder
> ```

### 3. Развёртка на свой VPS за 1 клик

1. Откройте **Настройки → Синхронизация и облако → Проекты** и выберите **Развернуть свой сервер Clowder на VPS (SSH в 1 клик)**.
2. Выберите сервер на Ubuntu 22.04/24.04 или Debian 12/13 из хранилища (или введите реквизиты подключения вручную).
3. Укажите автоматический бесплатный HTTPS `<ip>.sslip.io` или свой домен, дождитесь завершения установки и сохраните 128-битный код восстановления.

Ручное администрирование сервера, `doctor`, бэкапы в S3/B2 и подписанные обновления описаны в [server/README.md](server/README.md).

### 4. Сборка и запуск тестов из исходников

**Требования:** Node.js **22+** (`>=22`), npm и Go (нужен только при сборке `server/`).

```bash
git clone https://github.com/cipheroute/clowder-ssh.git
cd clowder-ssh
npm ci

# Сборка фронтенда и плагинов
npm run build

# Режим разработки (Vite + Electron)
npm run dev

# Сборка пакета под текущую ОС
npm run pack
```

Запуск автоматических проверок локально:

```bash
# Property-based доказательства (25 инвариантов, 10 800 испытаний)
node --test --import tsx \
  domain/clowderInvariants.prop.test.ts \
  electron/bridges/githubRepo/cryptoInvariants.prop.test.cjs \
  electron/bridges/clowderServer/sshDeployInvariants.prop.test.cjs

# Сквозные E2E-тесты Electron (3 профиля) и VPS/Go-сервера
# (Linux; нужны свежий `npm run build`, `weston` для headless Wayland и Go для серверного набора)
node scripts/clowder-e2e-suite.mjs
node scripts/clowder-e2e-vps.mjs

# Тесты Go-сервера с детектором гонок
cd server && go test -race -count=1 ./...
```

---

## Документация

- [Синхронизация и безопасность](docs/sync-and-security.md): трёхуровневая модель, формат шифрования, ротация ключей и изоляция категорий
- [Сборка и установка](docs/build-and-install.md): нюансы по ОС, настройка тайлинговых WM и Secret Service, свой OAuth Client ID
- [Руководство по clowder-server](server/README.md): установка на VPS, команды обслуживания, `doctor` и бэкапы в S3/B2
- [Политика безопасности](SECURITY.md): модель угроз, поддерживаемые версии и порядок сообщения об уязвимостях
- [История изменений](CHANGELOG.md): список релизов и нововведений
- [Участие в разработке](CONTRIBUTING.md): настройка окружения, тесты и правила pull request

---

## Лицензия и благодарности

Clowder распространяется как свободное ПО под лицензией **GNU General Public License v3.0 или более поздней версии** (`GPL-3.0-or-later`). Полный текст находится в файле [LICENSE](LICENSE).

В основе Clowder лежит [binaricat/Netcatty](https://github.com/binaricat/Netcatty) (версия 1.1.83). Спасибо авторам и контрибьюторам Netcatty за открытую базу на Electron, React и xterm.js, поверх которой в Clowder построены сквозная командная синхронизация через GitHub и собственный Go-сервер, выбираемые категории проектов и нативная поддержка тайлинговых оконных менеджеров Linux.
