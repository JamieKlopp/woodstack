/** OpenAPI 3.1 description of the Woodstack REST API for AI agent connectors and automation tools. */

type Obj = Record<string, unknown>

const ref = (name: string) => ({ $ref: '#/components/schemas/' + name })
const jsonBody = (schema: Obj, required = true) => ({ required, content: { 'application/json': { schema } } })
const jsonRes = (description: string, schema?: Obj) => ({
  description,
  ...(schema ? { content: { 'application/json': { schema } } } : {}),
})
const pathParam = (name: string, description: string) => ({ name, in: 'path', required: true, description, schema: { type: 'string' } })
const queryParam = (name: string, description: string, schema: Obj = { type: 'string' }) => ({ name, in: 'query', required: false, description, schema })

const errors = {
  '400': jsonRes('Invalid request', ref('Error')),
  '401': jsonRes('Missing or invalid credentials', ref('Error')),
  '403': jsonRes('Not allowed, or the API token lacks the write scope', ref('Error')),
  '404': jsonRes('Not found', ref('Error')),
}

const dateOrNull = { type: ['string', 'null'], description: 'ISO 8601 date or date-time, or null.' }

export function buildOpenApiSpec(serverUrl: string, version: string): Obj {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Woodstack API',
      version,
      description:
        'REST API for Woodstack, a self-hosted Kanban board with Timeline and Gantt views and task dependencies. ' +
        'Authenticate with a scoped API token: send "Authorization: Bearer wp_...". Tokens with the read scope can call GET endpoints; ' +
        'tokens with the write scope can also create and change data. Create tokens in Woodstack under the account menu, AI Connectors. ' +
        'A Model Context Protocol server is also available at /mcp.',
      license: { name: 'AGPL-3.0-only', identifier: 'AGPL-3.0-only' },
    },
    servers: [{ url: serverUrl, description: 'This Woodstack server' }],
    security: [{ bearerAuth: [] }],
    tags: [
      { name: 'Boards' },
      { name: 'Lists' },
      { name: 'Cards' },
      { name: 'Comments' },
      { name: 'Checklists' },
      { name: 'Dependencies' },
      { name: 'Search' },
      { name: 'Members' },
      { name: 'Webhooks' },
    ],
    paths: {
      '/api/boards': {
        get: {
          operationId: 'listBoards',
          tags: ['Boards'],
          summary: 'List boards',
          parameters: [
            queryParam('archived', 'exclude (default), include, or only.', { type: 'string', enum: ['exclude', 'include', 'only'] }),
            queryParam('templates', 'include (default), exclude, or only.', { type: 'string', enum: ['include', 'exclude', 'only'] }),
          ],
          responses: { '200': jsonRes('Boards visible to the token owner', { type: 'object', properties: { boards: { type: 'array', items: ref('BoardSummary') } } }), ...errors },
        },
        post: {
          operationId: 'createBoard',
          tags: ['Boards'],
          summary: 'Create a board',
          requestBody: jsonBody({
            type: 'object',
            required: ['title'],
            properties: {
              title: { type: 'string' },
              description: { type: 'string' },
              visibility: { type: 'string', enum: ['private', 'workspace'] },
              template: { type: 'string', description: '"standard" (default stage lists), "blank", or a template board id.' },
            },
          }),
          responses: { '201': jsonRes('Created board', ref('BoardSummary')), ...errors },
        },
      },
      '/api/boards/{boardId}': {
        get: {
          operationId: 'getBoard',
          tags: ['Boards'],
          summary: 'Get a board snapshot (lists, cards, labels, members, dependencies)',
          parameters: [pathParam('boardId', 'Board id')],
          responses: { '200': jsonRes('Board snapshot', ref('BoardSnapshot')), ...errors },
        },
        patch: {
          operationId: 'updateBoard',
          tags: ['Boards'],
          summary: 'Update board title, description, or visibility',
          parameters: [pathParam('boardId', 'Board id')],
          requestBody: jsonBody({
            type: 'object',
            properties: { title: { type: 'string' }, description: { type: 'string' }, visibility: { type: 'string', enum: ['private', 'workspace'] } },
          }),
          responses: { '200': jsonRes('Updated board', ref('BoardSummary')), ...errors },
        },
      },
      '/api/boards/{boardId}/lists': {
        post: {
          operationId: 'createList',
          tags: ['Lists'],
          summary: 'Create a list on a board',
          parameters: [pathParam('boardId', 'Board id')],
          requestBody: jsonBody({ type: 'object', required: ['title'], properties: { title: { type: 'string' }, index: { type: 'integer' } } }),
          responses: { '201': jsonRes('Created list', ref('List')), ...errors },
        },
      },
      '/api/lists/{listId}': {
        patch: {
          operationId: 'updateList',
          tags: ['Lists'],
          summary: 'Rename or update a list',
          parameters: [pathParam('listId', 'List id')],
          requestBody: jsonBody({ type: 'object', properties: { title: { type: 'string' } } }),
          responses: { '200': jsonRes('Updated list', ref('List')), ...errors },
        },
      },
      '/api/lists/{listId}/cards': {
        post: {
          operationId: 'createCard',
          tags: ['Cards'],
          summary: 'Create a card in a list',
          parameters: [pathParam('listId', 'List id')],
          requestBody: jsonBody({
            type: 'object',
            required: ['title'],
            properties: {
              title: { type: 'string' },
              description: { type: 'string' },
              startAt: dateOrNull,
              dueAt: dateOrNull,
              memberIds: { type: 'array', items: { type: 'string' }, description: 'Member ids to assign.' },
              index: { type: 'integer', description: 'Zero-based position in the list.' },
            },
          }),
          responses: { '201': jsonRes('Created cards', { type: 'object', properties: { cards: { type: 'array', items: ref('Card') } } }), ...errors },
        },
      },
      '/api/cards/{cardId}': {
        get: {
          operationId: 'getCard',
          tags: ['Cards'],
          summary: 'Get full card details (checklists, comments, attachments)',
          parameters: [pathParam('cardId', 'Card id')],
          responses: { '200': jsonRes('Card details', ref('CardDetail')), ...errors },
        },
        patch: {
          operationId: 'updateCard',
          tags: ['Cards'],
          summary: 'Update a card',
          parameters: [pathParam('cardId', 'Card id')],
          requestBody: jsonBody({
            type: 'object',
            properties: {
              title: { type: 'string' },
              description: { type: 'string' },
              startAt: dateOrNull,
              dueAt: dateOrNull,
              dueComplete: { type: 'boolean' },
              percentComplete: { type: 'integer', minimum: 0, maximum: 100 },
              isMilestone: { type: 'boolean' },
              parentCardId: { type: ['string', 'null'] },
            },
          }),
          responses: { '200': jsonRes('Updated card', ref('Card')), ...errors },
        },
      },
      '/api/cards/{cardId}/move': {
        post: {
          operationId: 'moveCard',
          tags: ['Cards'],
          summary: 'Move a card to a list at a position',
          parameters: [pathParam('cardId', 'Card id')],
          requestBody: jsonBody({
            type: 'object',
            required: ['listId', 'index'],
            properties: { listId: { type: 'string' }, index: { type: 'integer', minimum: 0 } },
          }),
          responses: { '200': jsonRes('Moved card', ref('Card')), ...errors },
        },
      },
      '/api/cards/{cardId}/archive': {
        post: {
          operationId: 'archiveCard',
          tags: ['Cards'],
          summary: 'Archive a card',
          parameters: [pathParam('cardId', 'Card id')],
          responses: { '200': jsonRes('Archived card', ref('Card')), ...errors },
        },
      },
      '/api/cards/{cardId}/restore': {
        post: {
          operationId: 'restoreCard',
          tags: ['Cards'],
          summary: 'Restore an archived card',
          parameters: [pathParam('cardId', 'Card id')],
          responses: { '200': jsonRes('Restored card', ref('Card')), ...errors },
        },
      },
      '/api/cards/{cardId}/members': {
        post: {
          operationId: 'assignCardMember',
          tags: ['Cards'],
          summary: 'Assign a person to a card',
          parameters: [pathParam('cardId', 'Card id')],
          requestBody: jsonBody({ type: 'object', required: ['memberId'], properties: { memberId: { type: 'string' } } }),
          responses: { '200': jsonRes('Updated card', ref('Card')), ...errors },
        },
      },
      '/api/cards/{cardId}/comments': {
        post: {
          operationId: 'addComment',
          tags: ['Comments'],
          summary: 'Add a comment to a card',
          parameters: [pathParam('cardId', 'Card id')],
          requestBody: jsonBody({
            type: 'object',
            required: ['body'],
            properties: { body: { type: 'string' }, parentCommentId: { type: ['string', 'null'], description: 'Reply to this top-level comment.' } },
          }),
          responses: { '201': jsonRes('Created comment', ref('Comment')), ...errors },
        },
      },
      '/api/cards/{cardId}/checklists': {
        post: {
          operationId: 'createChecklist',
          tags: ['Checklists'],
          summary: 'Add a checklist to a card',
          parameters: [pathParam('cardId', 'Card id')],
          requestBody: jsonBody({ type: 'object', properties: { title: { type: 'string' } } }, false),
          responses: { '201': jsonRes('Created checklist', ref('Checklist')), ...errors },
        },
      },
      '/api/checklists/{checklistId}/items': {
        post: {
          operationId: 'addChecklistItem',
          tags: ['Checklists'],
          summary: 'Add an item to a checklist',
          parameters: [pathParam('checklistId', 'Checklist id')],
          requestBody: jsonBody({ type: 'object', required: ['text'], properties: { text: { type: 'string' }, index: { type: 'integer' } } }),
          responses: { '201': jsonRes('Created checklist item', ref('CheckItem')), ...errors },
        },
      },
      '/api/check-items/{itemId}': {
        patch: {
          operationId: 'updateChecklistItem',
          tags: ['Checklists'],
          summary: 'Update or check/uncheck a checklist item',
          parameters: [pathParam('itemId', 'Checklist item id')],
          requestBody: jsonBody({
            type: 'object',
            properties: { text: { type: 'string' }, checked: { type: 'boolean' }, assigneeId: { type: ['string', 'null'] }, dueAt: dateOrNull },
          }),
          responses: { '200': jsonRes('Updated checklist item', ref('CheckItem')), ...errors },
        },
      },
      '/api/boards/{boardId}/dependencies': {
        get: {
          operationId: 'listDependencies',
          tags: ['Dependencies'],
          summary: 'List task dependencies on a board',
          parameters: [pathParam('boardId', 'Board id')],
          responses: { '200': jsonRes('Dependencies', { type: 'object', properties: { dependencies: { type: 'array', items: ref('Dependency') } } }), ...errors },
        },
        post: {
          operationId: 'createDependency',
          tags: ['Dependencies'],
          summary: 'Create a task dependency (FS, SS, FF, SF)',
          parameters: [pathParam('boardId', 'Board id')],
          requestBody: jsonBody({
            type: 'object',
            required: ['predecessorCardId', 'successorCardId'],
            properties: {
              predecessorCardId: { type: 'string' },
              successorCardId: { type: 'string' },
              depType: { type: 'string', enum: ['FS', 'SS', 'FF', 'SF'], default: 'FS' },
              lagDays: { type: 'integer' },
            },
          }),
          responses: { '201': jsonRes('Created dependency', { type: 'object' }), ...errors },
        },
      },
      '/api/boards/{boardId}/dependencies/{dependencyId}': {
        delete: {
          operationId: 'deleteDependency',
          tags: ['Dependencies'],
          summary: 'Remove a task dependency',
          parameters: [pathParam('boardId', 'Board id'), pathParam('dependencyId', 'Dependency id')],
          responses: { '200': jsonRes('Removed', { type: 'object', properties: { ok: { type: 'boolean' } } }), ...errors },
        },
      },
      '/api/search': {
        get: {
          operationId: 'searchCards',
          tags: ['Search'],
          summary: 'Search cards',
          parameters: [
            queryParam('q', 'Search text.'),
            queryParam('board', 'Limit to a board id.'),
            queryParam('archived', 'exclude, include, or only.'),
            queryParam('limit', 'Maximum results.', { type: 'integer' }),
          ],
          responses: { '200': jsonRes('Search results', { type: 'object', properties: { results: { type: 'array', items: { type: 'object' } }, total: { type: 'integer' } } }), ...errors },
        },
      },
      '/api/members': {
        get: {
          operationId: 'listMembers',
          tags: ['Members'],
          summary: 'List workspace members',
          responses: { '200': jsonRes('Members', { type: 'object', properties: { members: { type: 'array', items: ref('Member') } } }), ...errors },
        },
      },
      '/api/boards/{boardId}/webhooks': {
        get: {
          operationId: 'listBoardWebhooks',
          tags: ['Webhooks'],
          summary: 'List outbound webhooks for a board (board admin)',
          parameters: [pathParam('boardId', 'Board id')],
          responses: { '200': jsonRes('Webhooks', { type: 'object', properties: { webhooks: { type: 'array', items: ref('BoardWebhook') } } }), ...errors },
        },
        post: {
          operationId: 'createBoardWebhook',
          tags: ['Webhooks'],
          summary: 'Create an outbound webhook (board admin)',
          description: 'The signing secret is returned only in this response. Agent requests may be queued for approval.',
          parameters: [pathParam('boardId', 'Board id')],
          requestBody: jsonBody({
            type: 'object',
            required: ['name', 'url', 'events'],
            properties: {
              name: { type: 'string', maxLength: 120 },
              url: { type: 'string', format: 'uri', description: 'Public HTTPS endpoint.' },
              preset: { type: 'string', enum: ['generic', 'slack', 'teams'], default: 'generic' },
              events: {
                type: 'array',
                minItems: 1,
                items: { type: 'string', enum: ['card.created', 'card.moved', 'card.updated', 'card.completed', 'card.assigned', 'card.unassigned', 'intake.submitted', 'comment.created', 'mention.created'] },
              },
              secret: { type: 'string', minLength: 8, maxLength: 200, writeOnly: true, description: 'Optional signing secret of 8 to 200 characters, used exactly as supplied. Empty values, leading or trailing whitespace, non-text values, and out-of-range lengths are rejected with 400. Only omitting secret generates one. Pending approval proposals store a supplied secret separately in encrypted form.' },
              enabled: { type: 'boolean', default: true },
              signatureFormat: ref('WebhookSignatureFormat'),
              mentionedUserId: {
                type: ['string', 'null'],
                description: 'Optional member id. Filters mention.created, card.assigned, and card.unassigned to this member. Other events are unaffected. The member must be active and able to view the board at creation and at delivery. Set null to clear.',
              },
              assignedUserId: {
                type: ['string', 'null'],
                description: 'Alias for mentionedUserId. Both fields store the same person filter, which applies to card.assigned, card.unassigned, and mention.created. If both are supplied, they must match.',
              },
            },
          }),
          responses: {
            '201': jsonRes('Created webhook and its signing secret (shown once)', {
              type: 'object',
              properties: { webhook: ref('BoardWebhook'), secret: { type: 'string' } },
            }),
            '202': jsonRes('Queued for approval'),
            ...errors,
          },
        },
      },
      '/api/boards/{boardId}/webhooks/mention-members': {
        get: {
          operationId: 'listWebhookMentionMembers',
          tags: ['Webhooks'],
          summary: 'List active members eligible for a webhook mention or assignment filter (board admin)',
          parameters: [pathParam('boardId', 'Board id')],
          responses: {
            '200': jsonRes('Active members with access to the board', {
              type: 'object',
              properties: { members: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, displayName: { type: 'string' } } } } },
            }),
            ...errors,
          },
        },
      },
      '/api/boards/{boardId}/webhooks/{webhookId}': {
        patch: {
          operationId: 'updateBoardWebhook',
          tags: ['Webhooks'],
          summary: 'Update an outbound webhook (board admin)',
          parameters: [pathParam('boardId', 'Board id'), pathParam('webhookId', 'Webhook id')],
          requestBody: jsonBody({
            type: 'object',
            properties: {
              name: { type: 'string', maxLength: 120 },
              url: { type: 'string', format: 'uri' },
              preset: { type: 'string', enum: ['generic', 'slack', 'teams'] },
              events: {
                type: 'array',
                minItems: 1,
                items: { type: 'string', enum: ['card.created', 'card.moved', 'card.updated', 'card.completed', 'card.assigned', 'card.unassigned', 'intake.submitted', 'comment.created', 'mention.created'] },
              },
              enabled: { type: 'boolean' },
              signatureFormat: {
                type: 'string',
                enum: ['woodstack', 'stripe'],
                description: 'Signature format. Omit to keep the current format.',
              },
              mentionedUserId: {
                type: ['string', 'null'],
                description: 'Optional member id. Filters mention.created, card.assigned, and card.unassigned to this member. Other events are unaffected. The member must be active and able to view the board at creation and at delivery. Set null to clear.',
              },
              assignedUserId: {
                type: ['string', 'null'],
                description: 'Alias for mentionedUserId. Both fields store the same person filter, which applies to card.assigned, card.unassigned, and mention.created. If both are supplied, they must match.',
              },
            },
          }),
          responses: {
            '200': jsonRes('Updated webhook', { type: 'object', properties: { webhook: ref('BoardWebhook') } }),
            '202': jsonRes('Queued for approval'),
            ...errors,
          },
        },
        delete: {
          operationId: 'deleteBoardWebhook',
          tags: ['Webhooks'],
          summary: 'Delete an outbound webhook (board admin)',
          parameters: [pathParam('boardId', 'Board id'), pathParam('webhookId', 'Webhook id')],
          responses: { '200': jsonRes('Deleted'), '202': jsonRes('Queued for approval'), ...errors },
        },
      },
      '/api/boards/{boardId}/webhooks/{webhookId}/test': {
        post: {
          operationId: 'sendTestBoardWebhook',
          tags: ['Webhooks'],
          summary: 'Send a signed test delivery (board admin)',
          parameters: [pathParam('boardId', 'Board id'), pathParam('webhookId', 'Webhook id')],
          responses: { '200': jsonRes('Test delivery result'), ...errors },
        },
      },
    },
    webhooks: {
    'card.assigned': {
      post: {
        summary: 'A person or AI agent was assigned to a card',
        description: 'Sent to generic JSON webhooks subscribed to this event. Slack and Teams webhooks receive their respective message formats.',
        requestBody: jsonBody({
          type: 'object',
          required: ['event', 'boardId', 'timestamp', 'data'],
          properties: {
            event: { type: 'string', enum: ['card.assigned'] },
            boardId: { type: 'string' },
            timestamp: { type: 'string', format: 'date-time' },
            data: ref('CardAssignmentWebhookData'),
          },
        }),
        responses: { '200': { description: 'Delivery received' } },
      },
    },
    'card.unassigned': {
      post: {
        summary: 'A person or AI agent was removed from a card',
        description: 'Sent to generic JSON webhooks subscribed to this event. Slack and Teams webhooks receive their respective message formats.',
        requestBody: jsonBody({
          type: 'object',
          required: ['event', 'boardId', 'timestamp', 'data'],
          properties: {
            event: { type: 'string', enum: ['card.unassigned'] },
            boardId: { type: 'string' },
            timestamp: { type: 'string', format: 'date-time' },
            data: ref('CardAssignmentWebhookData'),
          },
        }),
        responses: { '200': { description: 'Delivery received' } },
      },
    },
    },
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'Woodstack API token (wp_...)',
          description: 'A scoped Woodstack API token created under the account menu, AI Connectors.',
        },
      },
      schemas: {
        Error: { type: 'object', properties: { error: { type: 'string' }, message: { type: 'string' } } },
        WebhookSignatureFormat: {
          type: 'string',
          enum: ['woodstack', 'stripe'],
          default: 'woodstack',
          description:
            'woodstack (default) sends x-woodstack-signature. stripe also sends x-woodstack-stripe-signature: t=<unix seconds>,v1=<lowercase hex HMAC-SHA256 of "<t>.<raw body>">, keyed with the UTF-8 bytes of the whole secret.',
        },
        CardAssignmentWebhookData: {
          type: 'object',
          required: ['cardId', 'cardNumber', 'title', 'listId', 'card', 'assignee', 'actor'],
          properties: {
            cardId: { type: 'string' },
            cardNumber: { type: 'integer' },
            title: { type: 'string' },
            listId: { type: 'string' },
            card: {
              type: 'object',
              required: ['id', 'number', 'title', 'boardId', 'listId'],
              properties: {
                id: { type: 'string' },
                number: { type: 'integer' },
                title: { type: 'string' },
                boardId: { type: 'string' },
                listId: { type: 'string' },
              },
            },
            assignee: { type: 'object', required: ['id', 'name', 'isAgent'], properties: { id: { type: 'string' }, name: { type: 'string' }, isAgent: { type: 'boolean' } } },
            actor: { type: 'object', required: ['id', 'name', 'isAgent'], properties: { id: { type: 'string' }, name: { type: 'string' }, isAgent: { type: 'boolean' } } },
          },
        },
        BoardWebhook: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            boardId: { type: 'string' },
            name: { type: 'string' },
            url: { type: 'string' },
            preset: { type: 'string', enum: ['generic', 'slack', 'teams'] },
            signatureFormat: ref('WebhookSignatureFormat'),
            mentionedUserId: { type: ['string', 'null'] },
            assignedUserId: { type: ['string', 'null'], description: 'Same person filter as mentionedUserId.' },
            events: { type: 'array', items: { type: 'string' } },
            enabled: { type: 'boolean' },
            hasSecret: { type: 'boolean' },
            createdBy: { type: ['string', 'null'] },
            createdAt: { type: 'string' },
            updatedAt: { type: 'string' },
          },
        },
        BoardSummary: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            title: { type: 'string' },
            description: { type: 'string' },
            visibility: { type: 'string', enum: ['private', 'workspace'] },
            archivedAt: { type: ['string', 'null'] },
          },
        },
        List: {
          type: 'object',
          properties: { id: { type: 'string' }, boardId: { type: 'string' }, title: { type: 'string' }, archivedAt: { type: ['string', 'null'] } },
        },
        Card: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            boardId: { type: 'string' },
            listId: { type: 'string' },
            number: { type: 'integer' },
            title: { type: 'string' },
            startAt: dateOrNull,
            dueAt: dateOrNull,
            percentComplete: { type: 'integer' },
            isMilestone: { type: 'boolean' },
            memberIds: { type: 'array', items: { type: 'string' } },
            labelIds: { type: 'array', items: { type: 'string' } },
            archivedAt: { type: ['string', 'null'] },
          },
        },
        CardDetail: {
          allOf: [
            ref('Card'),
            {
              type: 'object',
              properties: {
                description: { type: 'string' },
                checklists: { type: 'array', items: ref('Checklist') },
                comments: { type: 'array', items: ref('Comment') },
                attachments: { type: 'array', items: { type: 'object' } },
              },
            },
          ],
        },
        Checklist: {
          type: 'object',
          properties: { id: { type: 'string' }, cardId: { type: 'string' }, title: { type: 'string' }, items: { type: 'array', items: ref('CheckItem') } },
        },
        CheckItem: {
          type: 'object',
          properties: { id: { type: 'string' }, checklistId: { type: 'string' }, text: { type: 'string' }, checked: { type: 'boolean' } },
        },
        Comment: {
          type: 'object',
          properties: { id: { type: 'string' }, cardId: { type: 'string' }, body: { type: 'string' }, memberId: { type: ['string', 'null'] }, createdAt: { type: 'string' } },
        },
        Dependency: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            boardId: { type: 'string' },
            predecessorCardId: { type: 'string' },
            successorCardId: { type: 'string' },
            depType: { type: 'string', enum: ['FS', 'SS', 'FF', 'SF'] },
            lagDays: { type: 'integer' },
          },
        },
        Member: {
          type: 'object',
          properties: { id: { type: 'string' }, username: { type: 'string' }, displayName: { type: 'string' }, role: { type: 'string' } },
        },
        BoardSnapshot: {
          type: 'object',
          properties: {
            board: ref('BoardSummary'),
            lists: { type: 'array', items: ref('List') },
            cards: { type: 'array', items: ref('Card') },
            labels: { type: 'array', items: { type: 'object' } },
            members: { type: 'array', items: { type: 'object' } },
            dependencies: { type: 'array', items: ref('Dependency') },
          },
        },
      },
    },
  }
}
