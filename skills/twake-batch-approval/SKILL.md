---
name: twake-batch-approval
description: Use before making 3 or more writes with a Twake.ai server (several tasks, uploads, drafts, events or posts), to have the user approve the exact list once with approve_batch.
---

# Approving a series of Twake.ai writes at once

Each Twake.ai write asks the user for approval. For a series, have them approve the list once:

1. **Work out every call**: the tool and its exact arguments. Ask the user only for what you do not know (a date, a recipient). Their yes comes in the next step.
2. **Call `approve_batch`** of that server straight away, with `actions: [{ tool, arguments }, …]`. The user reads the whole list there, and can refuse some of its actions.
3. **Make every approved call**, with exactly the arguments you listed plus the `batchId`, within 15 minutes. The answer of `approve_batch` says which ones they are, and what to do with the others.

An action that changes after that (another title, another folder) is approved again, on its own or in a new batch.

A call that needs the result of another (assigning a task you are creating, moving a file you are uploading) goes in a second batch, with the identifiers the first one gave.

A batch is for one server and one session: one for Projects, another for Drive.

Mail's `batch_*` tools (`batch_move`, `batch_mark_read`…) are one write on several e-mails, and ask once already.
