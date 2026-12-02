# Trust boundaries

This page says whom Tether defends against, whom it does not, and which checks do that work. Read it before you add, change or remove a security check.

A *security check* here means code that refuses a request or an operation because of who is asking or where the request came from.

## What Tether protects

* The contents of the user's Markdown documents.
* Private review data: notes, replies and review state, which Tether keeps in its own store and not in the documents.
* Credentials that Tether holds, such as reader cookies.
* Deliberate change: a document or a review changes only because the user, or a program acting for them, asked for that change.

Ordinary use counts as much as any of these. The user must be able to reopen their own documents after the computer sleeps, after a reboot, and after Git replaces files during a checkout, pull or rebase, without authorizing anything again. A check that breaks this is a defect, even when it was added for security.

## Who can reach Tether

Each OS account and Tether profile runs its own daemon. The daemon listens on `127.0.0.1` only, so nothing on another machine can connect to it.

| Caller | How Tether treats it | What enforces that |
| --- | --- | --- |
| A program running as the same OS account | Trusted | The account check |
| A program running as another OS account | Refused | The account check |
| A web page open in the user's browser | Not trusted | The Host check, the Origin check, the content security policy |
| The content of a document | Data, never code | Rendering, the content security policy |
| A caller on another machine | Cannot connect | The loopback listener |

### Programs running as the same OS account

These are the CLI, an agent's MCP server and the integrations for hosts such as Paseo and cmux. On macOS the daemon checks, on every request, that the connecting process belongs to the same OS account as the daemon. It refuses any other account.

Tether does not limit what a same-account program may do. It may open any Markdown file the account can read and use every operation. The reason: such a program can already read and change those files without Tether, so a permission or ticket inside Tether stops no attacker, and it can lock the user out. Tether does not claim to contain malicious software that runs as the user.

The Folio and the list of open views record what the user is working on. Tether does not consult them to decide whether a caller may open a document.

**An agent's identity is a label, not a permission.** Tether works out which agent conversation is calling, so that a reply shows its author and a Go reaches the right agent. When it can't, it issues an ID that the agent passes back as `agent`. Codex sends its thread ID with each call, and inside Paseo the plugin sends Paseo's agent ID. For Claude Code, Tether finds the process that owns the connection and reads that process's session ID from Claude Code's own session record. It reads there and writes nothing. Tether never uses an identity or a name to decide what a caller may do; a same-account program could claim either. Refusing a name that another agent holds is not a security check. It keeps two agents from looking the same to the user. Nor is refusing the user's own ID or name to an agent; it keeps an agent's words from showing as the user's.

**Agents are the one exception.** A harness such as Claude Code or Codex asks the user before an agent edits certain files, and a sandbox may refuse the edit outright. Installing Tether lets its own tools run without that question: through one rule in Claude Code's settings, and through an approval setting in the plugin for Codex. A user may also let an agent run the `tether` command freely. So Tether writes no file for an agent, through a tool or through a command. It does not save a document's body, create a document or move a file. The agent does each with its own tools, where its harness sees the edit and can refuse it, and Tether then reads the result. `moved` records a move the agent has already made, and only when the file at the new place holds the same text. Saving a body is left to the reader, for the user's own edits.

This limits what Tether offers an agent, not what a program can do. A program that imitates the reader's requests can still save a body. That takes deliberate imitation, which is the malicious same-account program Tether does not claim to contain.

### Web pages

A page from any website, open in the user's browser, can send requests to `127.0.0.1`. The browser runs as the user, so those requests pass the account check. The account check cannot tell Tether's reader from a hostile page. Three checks do that:

* **Host.** The daemon refuses a request whose `Host` header is not its own address. This stops a hostile hostname that has been made to resolve to `127.0.0.1`.
* **Origin.** The daemon refuses a request that changes state unless it comes from the daemon's own origin. This stops a page on another site from submitting changes. It applies the same check to the reader's event socket, `api/events`, which only reads: a WebSocket is not bound by the same-origin policy, so without it a page on another site could read the stream.
* **Content security policy.** The reader's pages carry a policy that lets only Tether's scripts run, and forbids other sites from framing them.

One state-changing route matters beyond the user's documents: the reader's connection panel installs Tether's plugin in an agent host on one click, which edits that host's configuration. The Host and Origin checks are what keep a page on another site from doing it. It is not an agent tool, for the reason under "Agents are the one exception".

The cmux bridge, a helper Tether starts to type into cmux, runs a second `127.0.0.1` listener. No browser ever calls it. On macOS it applies the account check and the Host check, and refuses any request that carries an `Origin`, which every web page's request does. On other platforms it requires the control token. Text it types into a terminal is one line built from IDs, checked before typing: a typed newline would submit and a control character would act on the terminal. A message cmux or `codex queue` delivers without typing carries the Go's text as data, so it has no such check.

### Document content

A document may contain HTML, links and images written by someone else. The reader displays them and must never run script from a document. The content security policy enforces this by allowing only scripts that Tether has marked as its own. Tether applies that mark to its own HTML and never to document content.

### Other machines and other platforms

* **Remote access.** Tether serves no other machine. If it does again, that deployment has its own boundary, in which every caller signs in. The rule that a same-account program is trusted describes the local daemon only.
* **Platforms other than macOS.** There the daemon cannot verify which account owns a connection. So each reader view is tied to a cookie, which a one-use launch ticket sets, and the control routes and the agent tools require the control token. On macOS the account check does that work, and none of the three exists. They stay elsewhere until the maintainer approves a replacement.
* **Installing and updating.** The install line fetches the installer from Tether's GitHub release over HTTPS, and the installer carries the checksum of the package it then downloads. An installed Tether accepts an update only when its signed metadata verifies against the trust material already installed. An update replaces the plugin's files in each agent host, including the instructions agents read, and no one reviews them first. The signature check is what protects those files. Nothing on this page loosens it.

## Checks that protect work, not secrets

Some checks exist to stop lost work, and need no attacker to justify them:

* A save states the revision it expects, and Tether refuses it when the file has changed since.
* A save states the locator generation it was aimed at, and Tether refuses it after the document has been pointed at a different file. A recorded move keeps the generation.
* A save replaces the file in one step.
* Changes to one path run one at a time.
* Within a single read or save, Tether confirms that the file it opened is the file it acts on.
* A reply or note repeated within ten minutes is recognized by its content and applied once.
* A reply marks as handled only what Tether has shown that agent. A message the agent has not seen comes back with the reply's result.
* `moved` follows a file only when the file at the new place holds the same text.

"Same-account programs are trusted" is no reason to remove any of these.

These checks do not justify remembering a file's or folder's identity, meaning its device and inode numbers, from one operation to the next. A reboot or a Git checkout changes those numbers legitimately.

## What Tether changes outside its own folders

Installing Tether is the user's consent to every change below. The README lists them before the install line. Tether asks no further question for any of them, and a contributor does not add one.

* A plugin in each agent host found: Claude Code and Codex. It carries the review tools and both skills.
* One rule in Claude Code's settings, which lets those tools run without asking.
* In a packaged install, a macOS login item, which starts the service.
* Tether's plugin in Paseo, when Paseo is present. Tether leaves Paseo's switch for plugins as it was.
* The guide, in the user's Tether documents folder.

Five limits keep this within what the user agreed to:

* **Tether records a change before making it.** Uninstall removes what the record lists, including after an install that stopped halfway.
* **An update or an automatic repair restores only Tether's own files:** the plugin's files, the port written in them, and a guide the user has not edited. It never puts back a permission rule the user removed, and never re-enables a plugin the user disabled. Only `tether setup`, run by the user, does that, with one exception, below.
* **An update connects no agent host Tether was not installed into:** neither one from an install made before the bundle, whose user agreed to less, nor one installed later. The reader offers the connection in one click, for that host alone, and never repairs a host Tether was installed into.
* **The one exception is the update from a 0.1 release** (Hart, December 2). In a packaged installation, after the service's first start converts a store from a 0.1 release, it runs setup once, limited to Claude Code and Codex: their plugin and Claude Code's permission rule, as a first installation adds them. That setup may install the plugin in a host Tether never connected and turn a disabled plugin back on in either host; 0.1 releases installed neither the plugin nor the rule, so nothing the user removed or turned off is restored. It runs once per converted store, and never from a source checkout.
* **Tether edits no shell profile as part of the bundle.** The cmux hook is a separate step that the user asks for.

A new change outside Tether's folders goes to the maintainer first, because the README's list is what the user agreed to. Say what it changes and how uninstall reverses it.

## Adding, changing or removing a security check

**Applying this page needs no approval.** A new route that changes state gets the Origin check. A new way of displaying document content keeps script from running. This is ordinary work.

**Write the reason beside the check.** When you add or change a security check, say in a note which caller above it defends against, what action it stops, and which ordinary use it could also refuse. An existing check with no stated reason is not wrong for that. Find its reason in the Git history, the tests and this page before you judge it. A test that asserts a check shows what the code does, not that the check is needed.

**If you believe an attack gets past the checks on this page,** do not add a new kind of check on your own. Describe the attack: which caller in the table carries it out, the steps, what the caller reads or changes, the smallest change that would stop it, and what ordinary use that change would cost. Give that to the maintainer, who decides. The reason: checks added against attacks that nobody had described have refused users their own documents after a reboot or a checkout, and stopped no one.

**If you believe a check is unnecessary,** do not delete it on your own either. Say what it was added for, why that reason no longer holds, and what else depends on it. The maintainer decides.

## When to revise this page

Revise it when Tether is deployed in a new way, when callers are authorized differently, or when the list of protected things changes. The maintainer approves changes to it.
