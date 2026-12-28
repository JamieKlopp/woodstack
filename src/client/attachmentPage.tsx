import { brandTitle, getBranding } from '../shared/branding'
const appName = () => getBranding().appName
import { boardThemeAttr, customThemeDark, customThemeKind, customThemeStyle, resolveBoardTheme, useRootAccent, useRootCustomTheme } from './customThemeView'
import type { CustomTheme, ThemeTokens } from '../shared/customTheme'
import { useEffect, useState } from 'react'
import type { Attachment } from '../shared/types'
import { api, href } from './api'
import { go } from './route'
import { boardTheme } from '../shared/palette'
import {
  ViewerContent,
  ZoomControls,
  attachmentDownloadHref,
  attachmentSizeLabel,
  viewerKind,
  zoomable,
} from './attachmentViewer'
import { messageOf } from './ui'
import { WaypointLogotype } from './logotype'

interface AttachmentInfo {
  attachment: Attachment
  boardId: string
  boardTitle: string
  boardTheme: string
  customTheme?: CustomTheme | null
  thumbnailThemeTokens?: ThemeTokens | null
  backgroundThemeTokens?: ThemeTokens | null
  cardId: string
  cardTitle: string
  office: boolean
}

/** Full-page document viewer at /view/attachment/:id ("Open in new tab"). */
export function AttachmentPage({ attachmentId }: { attachmentId: string }) {
  const [info, setInfo] = useState<AttachmentInfo | null>(null)
  const [error, setError] = useState('')
  const [zoom, setZoom] = useState(1)

  useEffect(() => {
    let gone = false
    setInfo(null)
    setError('')
    setZoom(1)
    api<AttachmentInfo>('api/attachments/' + encodeURIComponent(attachmentId))
      .then((data) => {
        if (!gone) setInfo(data)
      })
      .catch((err) => {
        if (!gone) setError(messageOf(err) || 'This attachment could not be opened')
      })
    return () => {
      gone = true
    }
  }, [attachmentId])

  const file = info?.attachment ?? null
  const customTheme = info ? (info.boardTheme === 'thumbnail' || info.boardTheme === 'background' ? resolveBoardTheme(info.boardTheme, [], info.thumbnailThemeTokens, info.backgroundThemeTokens) : info.customTheme ?? null) : null
  const theme = info ? boardThemeAttr(info.boardTheme, customTheme, boardTheme(info.boardTheme)) : 'default'
  useRootCustomTheme(customTheme)
  useRootAccent(info ? info.boardTheme : 'default', customTheme)
  useEffect(() => {
    document.title = file ? file.name + ' · ' + brandTitle() : 'Document viewer · ' + brandTitle()
  }, [file])

  const kind = file ? viewerKind(file) : 'other'
  const cardPath = info ? 'b/' + encodeURIComponent(info.boardId) + '/c/' + encodeURIComponent(info.cardId) : ''
  const uploaded = !!file && file.kind === 'file' && !file.external

  function back() {
    if (cardPath) go(cardPath)
    else if (window.history.length > 1) window.history.back()
    else go('')
  }

  function close() {
    if (window.opener && !window.opener.closed) {
      window.close()
      return
    }
    back()
  }

  return (
    <div className="doc-page" data-theme={theme} data-theme-dark={customThemeDark(customTheme)} data-theme-kind={customThemeKind(customTheme)} style={customThemeStyle(customTheme) as React.CSSProperties}>
      <header className="doc-page-head">
        <a className="doc-page-brand" href={href('')} onClick={(event) => { event.preventDefault(); go('') }} aria-label={appName() + " boards"}>
          <WaypointLogotype tone="light" />
        </a>
        <div className="doc-page-title">
          <strong title={file?.name}>{file?.name ?? 'Document viewer'}</strong>
          <span className="muted">
            {file && attachmentSizeLabel(file.size) ? attachmentSizeLabel(file.size) : ''}
            {info?.cardTitle ? (file && attachmentSizeLabel(file.size) ? ' · ' : '') + 'Card: ' + info.cardTitle : ''}
          </span>
        </div>
        <div className="doc-page-actions">
          {file && zoomable(kind) && <ZoomControls zoom={zoom} onZoom={setZoom} />}
          {info && (
            <a className="ghost" href={href(cardPath)} onClick={(event) => { event.preventDefault(); back() }}>Back to card</a>
          )}
          {uploaded && file && <a className="ghost primary-ish" href={attachmentDownloadHref(file)} download={file.name}>Download</a>}
          {file?.kind === 'link' && <a className="ghost" href={file.url} target="_blank" rel="noopener noreferrer">Open link</a>}
          <button type="button" className="ghost" onClick={close}>Close</button>
        </div>
      </header>
      <main className="doc-page-body attach-viewer-body">
        {error && (
          <div className="viewer-fallback">
            <p className="viewer-fallback-name">This attachment cannot be shown</p>
            <p className="muted">{error}</p>
            <div className="row"><a className="ghost" href={href('')} onClick={(event) => { event.preventDefault(); go('') }}>Go to boards</a></div>
          </div>
        )}
        {!error && !file && <p className="muted viewer-loading">Opening the document…</p>}
        {file && (
          <div className="viewer-zoom-stage doc-page-stage" style={zoom !== 1 ? { zoom } : undefined}>
            <ViewerContent file={file} kind={kind} />
          </div>
        )}
      </main>
    </div>
  )
}
