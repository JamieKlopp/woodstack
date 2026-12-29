# Card assignments and board access

Assigning a person to a card or checklist item never adds them to the board and never changes their board role. This applies to the web app, REST API, MCP, card and timeline creation, card updates, bulk operations, copying, moving, templates, imports, automation, AI plans, approved proposals, and undo.

## Who can be assigned

An active workspace member can be assigned if they can already view the board:

- Workspace admins can view every board.
- On a workspace-visible board, every workspace member has implicit access.
- On a private board, other people need to have been added to that board.
- Read-only viewers and observers can be assigned and remain read-only. An existing explicit board role stays unchanged.

A board admin changes access separately through the board's member settings.

## When the person has no access

Direct assignments and direct creation reject the request with an error naming the person. Creating a card with an invalid assignee rolls back the whole card. Approving or undoing a pending proposal checks access again at the time it runs.

Imports skip assignments for people without access and report a warning while importing the rest of the cards. Templates, automation, and copying skip assignees who do not have access to the destination board, because those operations create new assignments. Moving a card to another board keeps its stored assignments. Restoring a deleted card or checklist item also keeps the stored assignments, including people who cannot currently view the board. Those restored assignments stay inactive until the person can view the board again. Existing assignments retain deactivated people's history when copied, as long as those people can still view the board; new assignments require an active person.

Imports add only the importing user as an explicit board member. On a workspace-visible imported board, other workspace members can still be assigned through their existing access. On a private imported board, a board admin must add collaborators separately before assigning them.

Templates and board copies preserve assignees with implicit workspace access. Copying a board transfers existing explicit board memberships, with the same roles, only when **keep members** is selected.

## Inactive assignments

Changing a board's visibility never deletes card or checklist assignments. Removing someone from a private board also leaves their assignments stored. An assignment is inactive while that person cannot currently view the board. Inactivity is computed from current access, so it is not a stored flag and needs no migration.

While an assignment is inactive:

- It grants no board access.
- It sends that person no notifications, including assignment notices, mentions, comment notices, due reminders, digests, emails, and webhooks aimed at them. Notification delivery already skips people who cannot view the board.
- It does not appear in that person's My Work, search, Control Tower, or other personal views, because those views only include boards the person can see.

The assignment becomes active again automatically when access returns, either because visibility changes back to workspace or because the person is added to the board.

People who can see the board still see inactive assignees. Their name is shown with "(no access)", and the avatar is dimmed. Inactive assignees stay in the card's assignee list, so a client that resends the full list does not drop them. Re-sending an assignee who is already stored is a no-op, even if that assignment is inactive. Assigning someone who is not already stored and cannot view the board is still rejected. An editor can remove an inactive assignee. Saving a checklist item with its current inactive owner leaves that owner in place; choosing a different person without access is rejected, and choosing no owner clears it.

Assignees are stored separately from board membership, so they continue to appear on cards without an explicit board membership.

## Assignment webhooks

Board webhooks can subscribe to `card.assigned` and `card.unassigned`, optionally filtered to one person with `assignedUserId` (equivalent to `mentionedUserId`). See [Card assignment events](../ARCHITECTURE.md#card-assignment-events) for the payload and the operations that send or suppress these events.

## Reviewing existing memberships

Earlier versions added assignees to workspace-visible boards as board members. This could give a read-only workspace viewer or observer edit access. Earlier imports also added every mapped person to each imported board as a member or admin. Copying a board with members could carry those memberships forward.

The upgrade does not change existing memberships. There is no stored field identifying why a membership was created, and automatic assignment grants were not recorded as separate board membership events. Both the activity log and the audit log record the card assignment itself. Legacy activity is useful because the audit log was added later and its mirroring can fail.

Run [card-assignment-audit.sql](card-assignment-audit.sql) against a read-only connection or a backup copy:

```sh
sqlite3 -readonly /path/to/database.sqlite < docs/card-assignment-audit.sql
```

The query returns candidates whose membership timestamp is within two seconds of a recorded assignment, or that were created with an imported or copied board. It puts read-only workspace users who currently have edit access on the board first. `explicit_access_events` counts recorded intentional grants or role changes since the membership was added; check those before changing anything.

False positives are possible when an existing member was assigned around the same time, or when an import or copy intentionally shared a board. False negatives are possible when logs are missing, memberships were restored by undo, or the person was already assigned to the card. Review each candidate with the board admin and use the normal board member settings to remove or downgrade access that is not intended.
