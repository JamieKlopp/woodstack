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

Imports skip assignments for people without access and report a warning while importing the rest of the cards. Templates, automation, copying, moving, and restoring a deleted card skip assignees who do not have access to the destination board. Existing assignments retain deactivated people's history when copied or restored, as long as those people can still view the board; new assignments require an active person.

Imports add only the importing user as an explicit board member. On a workspace-visible imported board, other workspace members can still be assigned through their existing access. On a private imported board, a board admin must add collaborators separately before assigning them.

Templates and board copies preserve assignees with implicit workspace access. Copying a board transfers existing explicit board memberships, with the same roles, only when **keep members** is selected. Making a board private removes card and checklist assignments for people who lose access.

Assignees are stored separately from board membership, so they continue to appear on cards without an explicit board membership.

## Reviewing existing memberships

Earlier versions added assignees to workspace-visible boards as board members. This could give a read-only workspace viewer or observer edit access. Earlier imports also added every mapped person to each imported board as a member or admin. Copying a board with members could carry those memberships forward.

The upgrade does not change existing memberships. There is no stored field identifying why a membership was created, and automatic assignment grants were not recorded as separate board membership events. Both the activity log and the audit log record the card assignment itself. Legacy activity is useful because the audit log was added later and its mirroring can fail.

Run [card-assignment-audit.sql](card-assignment-audit.sql) against a read-only connection or a backup copy:

```sh
sqlite3 -readonly /path/to/database.sqlite < docs/card-assignment-audit.sql
```

The query returns candidates whose membership timestamp is within two seconds of a recorded assignment, or that were created with an imported or copied board. It puts read-only workspace users who currently have edit access on the board first. `explicit_access_events` counts recorded intentional grants or role changes since the membership was added; check those before changing anything.

False positives are possible when an existing member was assigned around the same time, or when an import or copy intentionally shared a board. False negatives are possible when logs are missing, memberships were restored by undo, or the person was already assigned to the card. Review each candidate with the board admin and use the normal board member settings to remove or downgrade access that is not intended.
