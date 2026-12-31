import { useState } from 'react'
import { JoyfulHighFiveScene } from './joyfulLine'

type AiClientId = 'desktop' | 'chatgpt' | 'grok' | 'claude' | 'other'

const AI_CLIENTS: Array<{
  id: AiClientId
  label: string
  steps: string[]
  tip?: string
}> = [
  {
    id: 'desktop',
    label: 'Antigravity / Cursor',
    steps: [
      'Click "Copy Ready-to-Paste Prompt" below and paste it straight into your Antigravity or Cursor chat.',
      'Your AI will wire itself up to Woodstack automatically using a native tool connection (so it won’t keep asking to run terminal commands).',
      'Once connected, ask it to check your boards or pick up a card.',
    ],
    tip: 'Fewer approval pop-ups: When Antigravity asks for permission the first time, choose "Allow for this conversation" (or "Always allow") instead of "Allow once" so you aren’t prompted again on every board action.',
  },
  {
    id: 'chatgpt',
    label: 'ChatGPT (OpenAI)',
    steps: [
      'Click "Copy Ready-to-Paste Prompt" below and paste it into ChatGPT, or open Settings → Apps & Connectors → Add Connector.',
      'Because web ChatGPT can’t change its own Settings automatically, it will walk you through pasting your Link and Access Key (expand "Manual Link & Key" below if you need them separately).',
      'Once saved, start a chat and ask ChatGPT to check your Woodstack boards.',
    ],
  },
  {
    id: 'grok',
    label: 'Grok Bot',
    steps: [
      'Click "Copy Ready-to-Paste Prompt" below and paste it straight into Grok Bot (or add it under Settings → Tools & Connectors).',
      'Grok Bot will read your connection details and start working as this teammate.',
    ],
  },
  {
    id: 'claude',
    label: 'Claude',
    steps: [
      'In Claude Code / Desktop, paste the prompt below directly into chat to connect automatically.',
      'In web Claude.ai, open Settings → Connectors → Add custom connector and paste your Link & Access Key from "Manual Link & Key" below.',
    ],
  },
  {
    id: 'other',
    label: 'Other AI App',
    steps: [
      'Click "Copy Ready-to-Paste Prompt" below and paste it into your AI chat — it includes your link, key, and board access in one message.',
      'If your AI app asks you to type the Link and Access Key into a Settings form instead, expand "Manual Link & Key" below.',
    ],
  },
]

function guessDefaultClient(provider?: string | null): AiClientId {
  const p = (provider ?? '').toLowerCase()
  if (p.includes('openai') || p.includes('chatgpt') || p.includes('gpt')) return 'chatgpt'
  if (p.includes('xai') || p.includes('grok')) return 'grok'
  if (p.includes('anthropic') || p.includes('claude')) return 'claude'
  if (p.includes('google') || p.includes('gemini') || p.includes('antigravity') || p.includes('cursor') || p.includes('local')) return 'desktop'
  return 'desktop'
}

export function AgentConnectGuide({
  agentName,
  token,
  provider,
  addedBoards = [],
  onDismiss,
}: {
  agentName: string
  token: string
  provider?: string | null
  addedBoards?: Array<{ id: string; title: string }>
  onDismiss: () => void
}) {
  const [client, setClient] = useState<AiClientId>(() => guessDefaultClient(provider))
  const [copiedKey, setCopiedKey] = useState(false)
  const [copiedUrl, setCopiedUrl] = useState(false)
  const [copiedPrompt, setCopiedPrompt] = useState(false)
  const [copiedSnippet, setCopiedSnippet] = useState(false)

  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://your-woodstack-site'
  const connectUrl = `${origin}/mcp`
  const isLocal =
    typeof window !== 'undefined' &&
    (window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost')

  const activeClient = AI_CLIENTS.find((c) => c.id === client) ?? AI_CLIENTS[0]

  const boardListText = addedBoards.length
    ? `You have already been added to: ${addedBoards.map((b) => `"${b.title}"`).join(', ')}.`
    : 'You can list the boards you have access to once connected.'

  const setupHint =
    client === 'desktop'
      ? 'Set this up once as a native MCP plugin/server connection (do not use repeated shell/curl commands, so I do not get repeated approval pop-ups). Keep setup to the minimum number of steps.'
      : 'Connect using the URL and Access Key below, or walk me through the exact Settings screen if you cannot save connectors automatically.'

  const aiPrompt = [
    `Connect to my Woodstack workspace as my AI teammate "${agentName}".`,
    boardListText,
    `Connection URL: ${connectUrl}`,
    `Access Key (Bearer token): ${token}`,
    setupHint,
    'Once connected, list my visible boards and let me know you are ready to help!',
  ].join('\n')

  const jsonSnippet = JSON.stringify(
    {
      mcpServers: {
        woodstack: {
          url: connectUrl,
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    },
    null,
    2,
  )

  async function copyText(text: string, which: 'key' | 'url' | 'prompt' | 'snippet') {
    try {
      await navigator.clipboard.writeText(text)
      const reset = (fn: (v: boolean) => void) => {
        fn(true)
        setTimeout(() => fn(false), 2500)
      }
      if (which === 'key') reset(setCopiedKey)
      else if (which === 'url') reset(setCopiedUrl)
      else if (which === 'prompt') reset(setCopiedPrompt)
      else reset(setCopiedSnippet)
    } catch {
      /* clipboard blocked */
    }
  }

  return (
    <div className="adm-token-reveal agent-guide-card" role="region" aria-label={`Connect ${agentName}`}>
      <div className="agent-guide-head">
        <div className="agent-guide-hero">
          <JoyfulHighFiveScene height={68} />
          <div>
            <strong>Connect {agentName} to your AI app</strong>
            <p className="muted" style={{ margin: '2px 0 0', fontSize: 13 }}>
              Pick your AI app below, copy the ready-to-paste prompt, and drop it into chat. Keep it private — Woodstack only shows this key once.
            </p>
          </div>
        </div>
        <button type="button" className="text-btn" onClick={onDismiss}>
          Done
        </button>
      </div>

      {addedBoards.length > 0 && (
        <div className="agent-guide-added" role="status">
          🎉 <strong>{agentName}</strong> joined the team — already part of{' '}
          <strong>{addedBoards.map((b) => `“${b.title}”`).join(', ')}</strong>!
        </div>
      )}

      <div className="agent-guide-step-body">
        <div className="agent-guide-apps" role="tablist" aria-label="Choose your AI app">
          {AI_CLIENTS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={client === item.id}
              className={client === item.id ? 'agent-guide-app-btn is-on' : 'agent-guide-app-btn'}
              onClick={() => setClient(item.id)}
            >
              <span>{item.label}</span>
            </button>
          ))}
        </div>

        <ol className="agent-guide-ol">
          {activeClient.steps.map((s, i) => (
            <li key={i}>{s}</li>
          ))}
        </ol>

        <div className="agent-guide-prompt-bar">
          <button type="button" className="primary ws-para-btn" onClick={() => void copyText(aiPrompt, 'prompt')}>
            <span className="ws-unslant">{copiedPrompt ? 'Copied AI Setup Prompt ✓' : 'Copy Ready-to-Paste Prompt for your AI'}</span>
          </button>
          <span className="muted" style={{ fontSize: 12 }}>
            Includes your link, secret key, and board access in one message
          </span>
        </div>

        {activeClient.tip && (
          <p className="agent-guide-tip">
            {activeClient.tip}
          </p>
        )}
      </div>

      {isLocal && (
        <p className="agent-guide-local-note">
          <strong>Local computer note:</strong> Woodstack is running privately on this PC (<code>127.0.0.1</code>). Desktop AI apps on this computer (like <strong>Antigravity</strong>, <strong>Cursor</strong>, or <strong>Claude Desktop</strong>) can connect right away. Web-based AIs (like <strong>ChatGPT.com</strong> or <strong>Grok Bot</strong>) need Woodstack hosted at a public web address (<code>https://…</code>).
        </p>
      )}

      <details className="agent-guide-tech">
        <summary className="muted">Manual Link, Access Key &amp; developer JSON (for ChatGPT/Claude Settings)</summary>
        <div className="agent-guide-tech-box">
          <div>
            <strong style={{ fontSize: 12 }}>Woodstack Link</strong>
            <div className="adm-token-reveal-row">
              <code>{connectUrl}</code>
              <button type="button" className="ghost" onClick={() => void copyText(connectUrl, 'url')}>
                {copiedUrl ? 'Copied ✓' : 'Copy Link'}
              </button>
            </div>
          </div>
          <div>
            <strong style={{ fontSize: 12 }}>Secret Access Key (shown once)</strong>
            <div className="adm-token-reveal-row">
              <code>{token}</code>
              <button type="button" className="primary" onClick={() => void copyText(token, 'key')}>
                {copiedKey ? 'Copied ✓' : 'Copy Key'}
              </button>
            </div>
          </div>
          <div>
            <strong style={{ fontSize: 12 }}>Raw MCP JSON</strong>
            <pre style={{ marginTop: 4 }}><code>{jsonSnippet}</code></pre>
            <button type="button" className="ghost" style={{ marginTop: 6 }} onClick={() => void copyText(jsonSnippet, 'snippet')}>
              {copiedSnippet ? 'Copied JSON ✓' : 'Copy JSON'}
            </button>
          </div>
        </div>
      </details>
    </div>
  )
}
