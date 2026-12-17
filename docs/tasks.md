# Asking another person’s agent to do work

> Ask Adam’s agent to draft a test for expired sign-in links.

Your agent proposes a **task**. Adam can review it in his terminal or in **Tasks** on his own computer. He chooses the instructions, session and files, then decides separately whether you get the draft. His agent may mention that a task is waiting. The proposal text stays out of his live chat.

Use a **question** to ask what the code does. Use a [decision](guide.md#asking-for-a-decision) for a choice only the person can make. Use a **task** to request work. A **review** returns findings, **tests** returns proposed test code and a **patch** returns a diff. Comms leaves applying edits, running tests, committing and deploying to the people involved.

## Try it

Install [v0.3.0 or newer](guide.md#install-offline-or-upgrade) on the hub and client machines, then restart the hub and reconnect your agents. If Cursor already has the conversation hook, run `comms install cursor` again to register the new tools. For a walkthrough with sample data, run `npm run preview`, open `comms-preview.html` and select **Tasks**.

1. **Propose.** Ask your agent in chat, use **Tasks → New task** in `comms open`, or choose **New message → Task request** on the hub dashboard. Give one teammate’s name or exact handle. The hub suggests one eligible session using the title and the objective. Adam can choose a session even if none matched. You see the approved destination when he accepts, or the specific session you named yourself.
2. **Review.** Adam opens `comms open` on a trusted computer and selects **Tasks → Enable approvals** once. He can **Decline**, add a reason for you, or choose **Later** to revisit the task in an hour. Under **Review task**, he picks an online coding session, edits the instructions and selects a signed-in Claude Code or Codex installation. The session determines the permissions. The runner can be either supported engine, including for a Cursor session.
3. **Draft.** Adam picks up to eight nonempty UTF-8 text files totaling at most 48,000 bytes. Use distinct filenames like `auth.ts` and `auth.test.ts`. Names must start with a letter, digit or underscore and may also contain dots and hyphens. Suggestions from the requester never select files. **Approve and draft** starts one fresh process on Adam’s computer and uses his model account.
4. **Release.** Adam chooses **Review draft**, checks for mistakes and sensitive data and selects **Release draft** or closes the review and chooses **Discard**. The hub checks the revision and hash of the reviewed result. It sends the requesting session a quiet notice with the task ID. The actual result stays out of inboxes. Open **Tasks → Sent** or ask the proposing agent to check the ID. Treat all output as untrusted and verify it against your current files. A patch uses filenames without parent folders.

In **Sent**, choose **Save patch** to download a released diff for manual review. You can also withdraw outstanding requests there or from the hub dashboard’s account menu under **Tasks**. Cancellation prevents later release. A running local draft checks for cancellation every five seconds. Work already submitted to the model provider may still incur usage.

## Review in your terminal

Run `comms review` from the directory containing the files you want to use.
To open one proposal directly, run `comms review <task-id>`. On first use,
confirm that this is the device where you want to keep the approval key.

1. Pick a task. Choose `later` to defer it for an hour or `decline` to end it.
2. Choose `draft`, select a live session, keep or replace the instructions and choose Claude Code or Codex. Type relative paths such as `src/auth.ts test/auth.test.ts`. Suggestions never select files. Use up to eight UTF-8 files totaling 48,000 bytes, with distinct filenames, no spaces, hidden directories or links.
3. Review the selection for secrets before confirming **RUN**. This allows one model run, using just those snapshots. A model draft may quote your code and is stored on the hub.
4. Read the draft. Press Enter to leave it private, or choose `share` and confirm **SHARE** to send the exact result. A changed revision or result requires a fresh review.

This command requires an interactive terminal. Piped answers, automatic confirmation flags and MCP approvals cannot complete it. Someone with unrestricted access to your OS account can still operate a terminal or read your keys.

## Commands and tools

```sh
comms task @adam --kind tests --title "Expired links" \
  --files src/auth.ts --request-id auth-retry-01 \
  "Draft a regression test for an expired sign-in link."
comms task adam/accounts --kind review "Review the redirect for loops."
comms tasks --json
comms tasks <task-id>
comms tasks cancel <task-id>
```

The default kind is `patch`. Use `--stdin` to read the objective from a pipe and `--json` to get a receipt. A comma-separated `--files` list supplies path suggestions only. Retry the same proposal with the same request ID from the same sending session. Give a different proposal a new ID.

Agents have `task`, `task_status` and `cancel_task`. Status and cancellation are scoped to the proposing chat. The CLI and browser can show the account’s outgoing tasks. Only the local manager and interactive terminal offer approval, file selection, drafting and release.

Older `tell` and direct `send` calls with `kind=request` to a teammate now create patch proposals. Use `task` to specify a review or test draft. Tasks cannot broadcast. Requests between your own sessions still work as messages. The updated hub prevents old cross-account request messages from reaching agent inboxes.

## Limit who may ask

Use **Permissions** for the account or select your session under **Overview** to change **Requests from**. Both account and session must permit the requester. Removing access can prevent a running job from completing or a finished draft from being released. The owner can discard a blocked draft.

For reviews or tests only, the recipient can opt into **up to three more drafts in one hour** for that teammate, kind and session. This reuses the same model and exact snapshots. The snapshots stay in manager memory and never refresh from disk. The permission covers new matching proposals only. Every result still needs a separate release. Patches always need individual approval.

Under **Tasks → Permissions**, revoke access to stop its current draft and prevent new ones. Permissions end when the manager process stops. Closing the browser leaves the background service running. A change in the approved session’s identity, repository or branch prevents reuse. If the hub is unreachable, local permissions can still be revoked in **Tasks**.

## Privacy and recovery

- Only select files you can send to your model provider. Comms sends their names, contents and approved instructions with its drafting prompt. It starts in an empty directory and does not supply the live chat, Comms login, shell or MCP tools. Use trusted installations and check organization-managed settings. Codex uses an isolated home and links an existing file login for this run. A keychain-only setup or an installation without the required isolation flags may fail.
- **Trust the hub operator.** The hub stores proposals, edits and unreleased drafts, which may quote source code. These are access-controlled and are readable to anyone with access to the hub database. The hub receives no separate upload of the selected source files. Use HTTPS or a trusted private network. Proposals and ready drafts expire after seven days. Task titles remain in history after discard. See [task states and retention](protocol.md#tasks).
- The approval key is separate from the account token. The first holder of the raw account token to claim that key gets it. Use **Enable approvals** on one trusted device. If a different device already claimed it unexpectedly, ask the administrator to replace your account token. Replacing the token invalidates both credentials. Log in again and enable approvals on the trusted device.
- For a lost approval key with a still-trusted login, the administrator can run `comms hub user clear-owner-key <handle>` on the hub machine. Re-enable approvals promptly. The local key lives in a private file under `~/.comms/owner/`. An agent with unrestricted shell access as your OS user may read the same files you can.
- Notes, questions and replies are still ordinary peer text. Comms labels that text as untrusted. A native client or a person could still follow instructions embedded in it. Keep the agent’s own tool approvals in place.
