# @formstr/mcp

A standalone [Model Context Protocol](https://modelcontextprotocol.io) (MCP) server that
exposes the **Formstr** super-app (forms, calendar, pages, drive, polls, kanban boards, spreadsheets, Mailstr
email) to any MCP host — Claude Code/Desktop, Cursor, and others. It builds on `@formstr/agent`
(the shared service layer + tool registry) and `@formstr/core` (Nostr primitives), and talks to
Nostr relays directly. Transport: **stdio**. Source is canonical on ngit (Nostr Git) — browse it
at
[gitworkshop.dev](https://gitworkshop.dev/npub1cgd35mxmy37vhkfcmjckk9dylguz6q8l67cj6h9m45tj5rx569cql9kfex/relay.ngit.dev/common-packages/tree/main/packages/mcp)
(GitHub is a read-only mirror).

Identity is powered by [`@formstr/signer`](https://www.npmjs.com/package/@formstr/signer) —
the same login engine the Formstr web app uses. Local keys are stored **NIP-49 encrypted
(`ncryptsec`)** inside an OS-keychain (or encrypted-file) keystore; a raw nsec is never
persisted. Remote keys stay in your NIP-46 signer.

> **Driving this from an AI agent?** Read [`AGENTS.md`](./AGENTS.md) — a task-oriented guide to
> every tool, the `confirm` gate, id/coordinate formats, and worked recipes. It is
> self-contained (setup included), so you can point a model straight at the raw file:
> `https://raw.githubusercontent.com/formstr-hq/common-packages/main/packages/mcp/AGENTS.md`.
> This README is the operator's setup guide.

## Quick start

```bash
# 1. Sign in once (terminal-interactive; key is stored encrypted in your keystore)
npx -y @formstr/mcp login

# 2. Point your MCP host at the server (see "Host configuration")
#    No key in the config — the account is unlocked from the keystore at startup.
```

Subcommands: `formstr-mcp login` · `formstr-mcp whoami` · `formstr-mcp accounts` ·
`formstr-mcp switch <npub>` · `formstr-mcp logout` · `formstr-mcp version` ·
`formstr-mcp help` · `formstr-mcp` (run the stdio server, the default). Run
`formstr-mcp help` (or `-h`) for the full usage.

## Version & updates

`formstr-mcp version` (or `-v` / `--version`) prints the installed version and checks the
npm registry for a newer release:

```text
$ formstr-mcp version
@formstr/mcp 0.5.0
Update available: 0.6.0 (you have 0.5.0).
Upgrade: npm install -g @formstr/mcp@latest
Or just re-run via: npx -y @formstr/mcp@latest
```

The update check is best-effort — if you're offline or the registry is unreachable it
prints the installed version and a note, never an error. If you run the server via
`npx -y @formstr/mcp` you already get the latest published version on each launch; pin a
version (`@formstr/mcp@0.5.0`) in your host config if you'd rather control upgrades.

## Sign-in

`formstr-mcp login` is fully terminal-interactive (no browser, no localhost server) and
offers four methods:

| Method                          | What happens                                                                                                                               |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| **Create** (new key)            | Generates a key, encrypts it with a passphrase you choose, and prints the `ncryptsec` once — **back it up**, it is the only recovery path. |
| **Import** (nsec/hex/ncryptsec) | Paste an `nsec…`, hex secret, or existing `ncryptsec1…`. Non-encrypted input is encrypted with your passphrase before storage.             |
| **Bunker URI** (NIP-46)         | Paste a `bunker://…` URI. Your key stays in the remote signer; only the session is stored.                                                 |
| **QR** (NIP-46 nostrconnect)    | A `nostrconnect://` URI is rendered as a terminal QR; scan it in Amber / nsec.app / nsecbunker.                                            |

**Where the key lives:** the OS keychain (macOS Keychain / Windows Credential Manager /
Linux Secret Service via `@napi-rs/keyring`). On hosts without a keychain (e.g. headless
Linux), set `FORMSTR_MCP_PASSPHRASE` to use an AES-256-GCM encrypted file at
`~/.config/formstr-mcp/keystore.enc` (mode `0600`). Multiple identities are supported
(`formstr-mcp accounts` lists them). Change the persisted active account with
`formstr-mcp switch <npub>`, or pick one for a single boot with `--account <npub>`; the
server follows the active account when neither is given, so switching accounts just works.
Both `switch` and `--account` accept either the `npub` (as shown by `accounts`) or the hex
pubkey.

**Defense in depth:** even on the encrypted-file fallback the stored key is _also_ NIP-49
encrypted, so recovering it needs **both** the keystore **and** the unlock passphrase.

**The agent never sees your key.** No tool returns key material, and login happens
out-of-band, so secrets never enter the chat transcript.

## Host configuration

After `login`, no key belongs in the config:

```json
{
  "mcpServers": {
    "formstr": {
      "command": "npx",
      "args": ["-y", "@formstr/mcp"]
    }
  }
}
```

Add `"--allow-writes"` to `args` to enable the gated (destructive/outward) tools,
`"--modules", "pages"` to register only the Pages tools (20 instead of 99), and
`"--relays", "wss://a,wss://b"` to override relays.

> **Note:** the default (no `--allow-writes`) is _not_ read-only. Create/import tools
> (`create_form`, `create_calendar_event`, `create_calendar`, `create_poll`, `create_page`,
> `import_form_from_naddr`) are always enabled and publish events on your identity. The
> flag gates the tools that modify or delete existing data or act toward other people
> (update / delete / share / submit / RSVP).

### Passing the ncryptsec passphrase

If your active account is an `ncryptsec` key (Create / Import login), the server needs its
passphrase to unlock at boot. An MCP host spawns the server with stdin wired to the
JSON-RPC channel, so it **can't prompt** — supply the passphrase through an `"env"` block in
the server entry of your MCP config (`mcp_config.json`, `claude_desktop_config.json`, Cursor's
`~/.cursor/mcp.json`, etc.):

```json
{
  "mcpServers": {
    "formstr": {
      "command": "npx",
      "args": ["-y", "@formstr/mcp"],
      "env": {
        "FORMSTR_MCP_NCRYPTSEC_PASSPHRASE": "your-passphrase-here"
      }
    }
  }
}
```

The host hands that value to the server as an environment variable at startup — it never
enters the chat transcript. Each account has its own passphrase, so this unlocks whichever
one is **active** (set it with `formstr-mcp switch <npub>`).

> **Tip:** prefer not to keep a passphrase in a config file? Use a **NIP-46 (bunker)**
> account instead — it reconnects from its stored session and needs **no** passphrase, so
> the config can stay secret-free. Run `formstr-mcp switch <npub>` to a bunker account.

## Using with Ollama (local models)

Ollama isn't an MCP client — it just runs the model. To drive this server with a **local**
model you need an MCP **host** that uses Ollama as its backend. A good, actively-maintained
option is [**Goose**](https://block.github.io/goose/) (open-source agent by Block; CLI +
desktop), which has both first-class Ollama support and native stdio MCP extensions.

**1. Pull a tool-calling-capable model and start Ollama:**

```bash
ollama pull qwen2.5     # llama3.1 / 3.2, mistral, … also work — the model MUST support tools
ollama serve            # serves the API on http://localhost:11434
```

A model **without** tool/function-calling support can chat but can't invoke this server's
tools (`list_forms`, `create_form`, …), so don't pick one of those.

**2. Sign in to formstr once** (stores your key in the keystore):

```bash
npx -y @formstr/mcp login
```

**3. Point Goose at Ollama** — `goose configure` → _Configure Providers_ → **Ollama**, then
enter the host (`http://localhost:11434`) and pick your model.

**4. Add this server as an extension** — `goose configure` → _Add Extension_ → **Command-line
Extension**, then answer the prompts:

| Prompt                | Value                                                         |
| --------------------- | ------------------------------------------------------------- |
| Name                  | `formstr`                                                     |
| Command               | `npx -y @formstr/mcp` (add `--allow-writes` to enable writes) |
| Timeout (secs)        | `300`                                                         |
| Environment variables | `FORMSTR_MCP_NCRYPTSEC_PASSPHRASE` = _your passphrase_        |

Goose passes that env var to the server when it spawns it (so it unlocks headlessly), and
saves the extension to `~/.config/goose/config.yaml`. Then just run `goose` (or `goose
session`) and ask it to work with your forms.

> **Bunker accounts need no passphrase** — skip the env-variable step and `formstr-mcp switch
<npub>` to a NIP-46 account (see the tip above); the extension then stores no secret.

The same approach works with any other Ollama-backed MCP host: point it at
`npx -y @formstr/mcp` and supply the passphrase through that host's env mechanism.

## Headless / unattended

Run `formstr-mcp login` once interactively to populate the keystore, then run the server
unattended. At boot the active account is unlocked headlessly:

- **ncryptsec accounts** decrypt using `FORMSTR_MCP_NCRYPTSEC_PASSPHRASE` (the passphrase
  you set during `login`). On an **interactive terminal** the server instead **prompts**
  for it (and re-prompts up to 3× on a typo) — so the env var is only _required_ when an
  MCP host spawns the server, since then stdin is the JSON-RPC channel and there's nobody
  to prompt. Each account has its own passphrase.
- **NIP-46 accounts** reconnect from their stored session — no passphrase needed. This is
  the simplest setup for a host: `formstr-mcp switch <npub>` to a bunker account and the
  config needs no secret at all.

**No terminal at all (unattended agents).** You can also supply the account as a NIP-49
encrypted key directly in the environment — `FORMSTR_MCP_NCRYPTSEC` (`ncryptsec1…`) plus
`FORMSTR_MCP_NCRYPTSEC_PASSPHRASE`. At boot the server decrypts it into memory and never reads
or writes the keystore, so `login` is not needed. A plain `nsec`/hex key is still never accepted.

| Variable                           | Meaning                                                           |
| ---------------------------------- | ----------------------------------------------------------------- |
| `FORMSTR_MCP_NCRYPTSEC`            | NIP-49 encrypted key to sign in from memory (no keystore)          |
| `FORMSTR_MCP_NCRYPTSEC_PASSPHRASE` | unlock the active / env ncryptsec account at boot                 |
| `FORMSTR_MCP_PASSPHRASE`           | encrypts the at-rest keystore **file** (keychain-less hosts only) |
| `FORMSTR_MCP_KEYSTORE`             | force `file` or `keychain` backend (optional)                     |
| `FORMSTR_MCP_CONFIG_DIR`           | keystore directory (default `~/.config/formstr-mcp`)              |
| `FORMSTR_RELAYS`                   | comma-separated relay override (optional)                         |
| `FORMSTR_MCP_DEBUG`                | print full stack traces on fatal errors (set to `1`)              |

CLI flags: `--relays <wss://a,wss://b>`, `--allow-writes`, `--account <npub|hex>`,
`--modules <pages,forms,…>`.
There is no plaintext-nsec path — a raw key is never read from env, flags, or a config file.

## Forms tools

The forms module is fully implemented — the MCP can create **every** field type the
service supports (more than the super-app builder UI currently exposes).

**Read (always on)**

- `list_forms` — your forms with ids, encryption status, and naddr coordinates.
- `get_form` — a form's fields, settings, and encryption status (pass `viewKey` for encrypted forms).
- `fetch_form_responses` — submissions with responder npub and per-field answers.

**Create / import (always on)**

- `create_form` — name, description, fields (short/paragraph/choice/dropdown/number/date/
  time/grid/file/signature/section), per-field `validation`, title/cover images, thank-you
  text, `publicForm`, `encrypted`, `allowedResponders`, `collaborators`, `notifyNpubs`.
- `import_form_from_naddr` — add a form by `naddr1…` / `pubkey:formId` to your forms list.

**Gated (require `--allow-writes` + `confirm: true`)**

- `update_form` — republish a form's name/fields/description.
- `share_form` — gift-wrap (NIP-59) an encrypted form's view key to collaborators.
- `delete_form` — publish a NIP-09 deletion.
- `submit_form_response` — submit a response on your identity.

Other modules (calendar, polls, drive, kanban) expose read/create tools and gated
actions; see the source under `src/tools/`. Kanban adds an assignment inbox for agents
(`list_kanban_inbox` + `claim_kanban_card`) — see [`AGENTS.md`](./AGENTS.md#kanban-12).

## Pages tools

Pages are encrypted Markdown documents. **v2 adds multi-writer documents with realtime
collaboration**: a shared doc keeps per-author versions under one `viewKey`, the owner
publishes a roster of editors, and live edits merge over Nostr via Yjs.

**Read / session (always on)**

- `read_page` — open any Pages link (`https://pages.formstr.app/doc/<naddr>#<nkeys>`),
  including links other people shared; decrypts with the key in the URL fragment.
- `list_pages` / `get_page` — your documents (pass `viewKey` for a shared one).
- `list_shared_pages` — docs shared with you; carries the `viewKey`.
- `get_page_tags` — private labels.
- `get_page_roster` — v2 access list: write mode (`restricted`/`open`) + members.
- `list_page_comments` — inline comments/suggestions.
- `open_page_collab` — start a **live** session on a shared doc; returns `sessionId`, the
  current text, and present peers.
- `get_page_collab` / `close_page_collab` — read / end an open session.

**Create (always on)**

- `publish_page` — publish Markdown as a view-key-encrypted page and return its
  `https://pages.formstr.app/doc/<naddr>#<nkeys>` link. Pass the returned `address` (or the full
  link) to update the same page and keep the same key; it reads the page and key record back
  from relays (with retries) and returns an error unless at least two relays have them. It never
  mints a new key during an update, preserves a multi-writer editor roster, and is not gated by
  `--allow-writes`. Long documents are chunked onto Blossom with fallback servers.
- `create_page` / `save_private_note` — encrypted Markdown.
- `set_page_tags` — set labels.

**Gated (require `--allow-writes` + `confirm: true`)**

- `update_page` / `delete_page` — replace content / NIP-09 delete.
- `share_page` — legacy edit-key link (`canEdit` for edit access).
- `share_page_collab` — **v2** multi-writer share (`mode` `restricted`/`open`, `members`);
  returns the share link.
- `edit_page_collab` — write Markdown into a live session (`mode` append/replace), merging
  via Yjs so humans see it live, and saving a snapshot.
- `add_page_comment` — inline comment.

> Live edits are **ephemeral** (Yjs); the durable state is the Markdown snapshot, which
> `edit_page_collab` writes by default (`save:false` to skip). The AI writes as the
> configured account identity. Typical flow: `list_shared_pages` → `open_page_collab` →
> `edit_page_collab` → `close_page_collab`.

## Sheets tools

Spreadsheets from [sheets.formstr.app](https://sheets.formstr.app), end-to-end encrypted: cells live on the user's
Blossom servers, relays only hold small encrypted pointers. Sheets are collaborative: everyone with edit access
writes their own version and edits are merged cell by cell, so the agent and people editing at the same time all
keep their changes.

- `list_sheets` / `get_sheet` / `read_sheet` — your sheets (owned and shared with you), their tabs and used ranges,
  and cell values, formulas and displayed text for a range.
- `create_sheet`, `update_sheet_cells`, `write_sheet_rows`, `append_sheet_rows`, `add_sheet_tab` — writes;
  formulas are recalculated with the app's engine. Gated (`confirm: true`).
- `share_sheet`, `revoke_sheet_access`, `get_sheet_link`, `delete_sheet` — access. Removing someone moves the
  sheet to new keys, so they can read nothing written after. Gated.

## Drive tools

Files in [drive.formstr.app](https://drive.formstr.app), encrypted on this computer before upload.

**Always on**

- `browse_files` / `get_file_info` — list files and their details.
- `upload_file` — encrypt a local file (`path`) and add it to the drive, optionally in a `folder` or on one `server`.
  Uses the first server on your Blossom list by default, with no fallback to others. Up to 100 MB.
- `download_file` — decrypt a file to a new local path (`saveTo`); never overwrites.

**Gated (require `--allow-writes` + `confirm: true`)**

- `rename_file`, `move_file`, `delete_file` (the encrypted blob stays on the server).

## Mail tools

Email through mailstr, using the same identity you logged in with (the account the
`you@mailstr.app` address is bound to). No key material leaves the signer.

**Read (always on)**

- `list_mail` — your inbox: sender, subject, date per message (kind-1059 gift-wrapped mail).
- `read_mail` — the full body of one message by its id.
- `list_mail_aliases` — every address (NIP-05 alias) this account can send as, and the default.
- `who_is_my_mail_address` — the signed-in identity, its default `From:`, and its aliases.

**Gated (require `--allow-writes` + `confirm: true`)**

- `send_mail` — send email to an npub/hex key, or an external address via the domain's SMTP bridge.
  Pass `from` to choose which alias to send as (one of your own addresses); omit it to send from
  an owned alias, or the npub mailbox when you have none. A `from` you do not own is rejected with
  the list of valid senders.
- `claim_mailbox` — start claiming `you@mailstr.app`. Returns a **Lightning invoice to pay in
  your own wallet** — the server holds no wallet, so it cannot pay it. Mail works once NIP-05
  propagates.
- `publish_mail_setup` — publish your profile (with the NIP-05 address) and the kind-10050
  delivery-relay list senders read.

**Aliases.** A mail identity is one Nostr key; an *alias* is a NIP-05 name bound to that key.
All of an account's aliases share one key and one inbox — mail is encrypted to the key, so which
alias a message was addressed to is only a header. `send_mail`'s `from` picks which alias appears
in the `From:`; `list_mail_aliases` shows the choices.

## Safety model

Destructive / outward tools are **not registered** unless `--allow-writes` (or
`FORMSTR_ALLOW_WRITES=true`) is set, AND each such call additionally requires
`"confirm": true`. Without `confirm`, the tool returns a structured "confirmation
required" message naming the irreversible effect instead of executing.

**Create tools are always on.** `--allow-writes` gates updates, deletions, shares,
submissions, and RSVPs — not creation. Creating a new form/event/calendar/poll/page
(and importing a form) publishes to relays on your identity even without the flag,
because a fresh entity can't clobber existing data. If you need a strictly read-only
server, don't connect an identity that matters.

`share_form` distributes only the view key (read access) — never the signing key.
Logging goes to stderr (stdout is the MCP transport).

## Tests

```bash
pnpm --filter @formstr/mcp test       # unit + stdio smoke test
pnpm --filter @formstr/mcp typecheck
pnpm --filter @formstr/mcp build      # single-file CJS bundle (keychain dep stays external)
```
