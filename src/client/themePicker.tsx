import { BOARD_THEME_KEYS, BOARD_THEMES, boardTheme } from '../shared/palette'
import type { CustomTheme, ThemeTokens } from '../shared/customTheme'

/** Header/top bar tone for each built-in theme, so the mini preview shows the theme's header color too. */
const THEME_HEADER: Record<string, string> = {
  default: '#111318',
  cobalt: '#0b1f4d',
  coral: '#5a1a12',
  terracotta: '#3b4432',
  cedar: '#3a2618',
  coastal: '#1d3f49',
  lavender: '#332c4d',
  midnight: '#080d1a',
  forest: '#07110c',
  'signal-orange': '#111318',
  'ochre-amber': '#111318',
  'timber-pine': '#111318',
  'lagoon-teal': '#111318',
  'blueprint-cobalt': '#111318',
  'plum-iris': '#111318',
  'carbon-mono': '#111318',
}

/**
 * Mini board preview for one theme choice: a header bar in the theme's top bar color with an accent dot,
 * the board canvas, two lists, and small cards. Colors come from the theme itself, so dark themes look dark.
 */
function ThemeMiniPreview({
  bg,
  header,
  list,
  card,
  accent,
  empty = false,
}: {
  bg: string
  header: string
  list: string
  card: string
  accent: string
  empty?: boolean
}) {
  return (
    <span className={empty ? 'theme-preview empty' : 'theme-preview'} aria-hidden="true" style={{ background: bg }}>
      <span className="theme-preview-bar" style={{ background: header }}>
        <span className="theme-preview-dot" style={{ background: accent }} />
        <span className="theme-preview-line" />
      </span>
      <span className="theme-preview-lists">
        <span className="theme-preview-list" style={{ background: list }}>
          <span className="theme-preview-card" style={{ background: card }} />
          <span className="theme-preview-card short" style={{ background: card }} />
        </span>
        <span className="theme-preview-list" style={{ background: list }}>
          <span className="theme-preview-card" style={{ background: card }} />
        </span>
        <span className="theme-preview-list" style={{ background: list }}>
          <span className="theme-preview-card short" style={{ background: card }} />
        </span>
      </span>
    </span>
  )
}

/** Checkmark badge shown on the selected theme. */
function ThemeCheck() {
  return (
    <span className="theme-choice-check" aria-hidden="true">
      <svg viewBox="0 0 16 16" width="11" height="11" focusable="false">
        <path d="M3.5 8.5l3 3 6-6.5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  )
}

/**
 * Visual theme picker: each choice shows the theme name, its mood, and a four-swatch preview
 * (board background, list, card, accent). Saved custom themes appear alongside the built-in ones.
 */
export function ThemePicker({
  value,
  onPick,
  disabled = false,
  label = 'Board theme',
  customThemes = [],
  onDesign,
  onEdit,
  onDelete,
  thumbnailTokens,
  thumbnailIsLinked = false,
  backgroundTokens,
  hasBackgroundImage = false,
  showAutoTheme = false,
}: {
  value: string | null | undefined
  onPick: (theme: string) => void
  disabled?: boolean
  label?: string
  customThemes?: CustomTheme[]
  /** Shows the "Design custom theme" button when given. */
  onDesign?: () => void
  onEdit?: (theme: CustomTheme) => void
  onDelete?: (theme: CustomTheme) => void
  /** Palette drawn from the current board's uploaded or pasted thumbnail, for the "Match thumbnail" choice. */
  thumbnailTokens?: ThemeTokens | null
  /** True when the board's thumbnail is a linked external image (its pixels are not stored here). */
  thumbnailIsLinked?: boolean
  /** Palette drawn from the board background image, for "Auto-theme from image". */
  backgroundTokens?: ThemeTokens | null
  /** True when the board has a background image (even if its palette is not ready). */
  hasBackgroundImage?: boolean
  /** Shows the Auto-theme from image control (Board settings). */
  showAutoTheme?: boolean
}) {
  const current = boardTheme(value)
  return (
    <div className="theme-picker">
      <div className="theme-choices" role="radiogroup" aria-label={label}>
        {BOARD_THEME_KEYS.map((key) => {
          const info = BOARD_THEMES[key]
          const on = current === key
          return (
            <button
              key={key}
              type="button"
              role="radio"
              aria-checked={on}
              className={on ? 'theme-choice on' : 'theme-choice'}
              disabled={disabled}
              data-theme-choice={key}
              onClick={() => {
                if (!on) onPick(key)
              }}
            >
              <ThemeMiniPreview
                bg={info.preview.bg}
                header={THEME_HEADER[key] ?? '#111318'}
                list={info.preview.list}
                card={info.preview.card}
                accent={info.preview.accent}
              />
              <span className="theme-choice-text">
                <span className="theme-choice-name">{info.name}</span>
                <span className="theme-choice-mood">{info.mood}</span>
              </span>
              {on && <ThemeCheck />}
            </button>
          )
        })}
        {(() => {
          const on = current === 'thumbnail'
          const t = thumbnailTokens ?? null
          const hint = t
            ? 'Colors from the board thumbnail'
            : thumbnailIsLinked
              ? 'Upload or paste a board thumbnail to pull its colors (linked images are not used)'
              : 'Upload or paste a board thumbnail to pull its colors'
          return (
            <button
              type="button"
              role="radio"
              aria-checked={on}
              className={(on ? 'theme-choice on' : 'theme-choice') + (t ? '' : ' theme-choice-empty')}
              disabled={disabled}
              data-theme-choice="thumbnail"
              title={hint}
              onClick={() => {
                if (!on) onPick('thumbnail')
              }}
            >
              <ThemeMiniPreview
                bg={t ? t.bg : '#ececec'}
                header={t ? t.topbar : '#c9cacc'}
                list={t ? t.list : '#dcdcdc'}
                card={t ? t.card : '#f7f7f7'}
                accent={t ? t.accent : '#a6a7aa'}
                empty={!t}
              />
              <span className="theme-choice-text">
                <span className="theme-choice-name">Match thumbnail</span>
                <span className="theme-choice-mood">{t ? 'From board thumbnail' : 'No uploaded thumbnail yet'}</span>
              </span>
              {on && <ThemeCheck />}
            </button>
          )
        })()}
        {customThemes.map((theme) => {
          const on = current === theme.key
          const t = theme.tokens
          return (
            <div key={theme.id} className={on ? 'theme-choice-wrap custom on' : 'theme-choice-wrap custom'}>
              <button
                type="button"
                role="radio"
                aria-checked={on}
                className={on ? 'theme-choice on' : 'theme-choice'}
                disabled={disabled}
                data-theme-choice={theme.key}
                onClick={() => {
                  if (!on) onPick(theme.key)
                }}
              >
                <ThemeMiniPreview bg={t.bg} header={t.topbar} list={t.list} card={t.card} accent={t.accent} />
                <span className="theme-choice-text">
                  <span className="theme-choice-name">{theme.name}</span>
                  <span className="theme-choice-mood">Custom theme</span>
                </span>
                {on && <ThemeCheck />}
              </button>
              {(onEdit || onDelete) && (
                <div className="theme-choice-actions">
                  {onEdit && (
                    <button type="button" className="text-btn" disabled={disabled} onClick={() => onEdit(theme)} aria-label={'Edit theme ' + theme.name}>
                      Edit
                    </button>
                  )}
                  {onDelete && (
                    <button type="button" className="text-btn danger" disabled={disabled} onClick={() => onDelete(theme)} aria-label={'Delete theme ' + theme.name}>
                      Delete
                    </button>
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>
      {showAutoTheme && (
        <AutoThemeFromImage
          value={value}
          disabled={disabled}
          onPick={onPick}
          thumbnailTokens={thumbnailTokens ?? null}
          thumbnailIsLinked={thumbnailIsLinked}
          backgroundTokens={backgroundTokens ?? null}
          hasBackgroundImage={hasBackgroundImage}
        />
      )}
      {onDesign && (
        <button type="button" className="ghost theme-design-btn" disabled={disabled} onClick={onDesign}>
          Design custom theme
        </button>
      )}
    </div>
  )
}

function AutoThemeFromImage({
  value,
  disabled,
  onPick,
  thumbnailTokens,
  thumbnailIsLinked,
  backgroundTokens,
  hasBackgroundImage,
}: {
  value: string | null | undefined
  disabled: boolean
  onPick: (theme: string) => void
  thumbnailTokens: ThemeTokens | null
  thumbnailIsLinked: boolean
  backgroundTokens: ThemeTokens | null
  hasBackgroundImage: boolean
}) {
  const hasThumb = !!thumbnailTokens
  const hasBg = !!backgroundTokens
  const both = hasThumb && hasBg
  const neither = !hasThumb && !hasBg
  const apply = (source: 'thumbnail' | 'background') => {
    if (value !== source) onPick(source)
  }
  let note: string | null = null
  if (neither) {
    if (thumbnailIsLinked && !hasBackgroundImage) {
      note = 'Add a board thumbnail or a board background image first. Linked thumbnail images are not used for colors.'
    } else if (hasBackgroundImage) {
      note = 'The board background image could not be read for colors. Try uploading it again, or add a board thumbnail.'
    } else {
      note = 'Add a board thumbnail or a board background image first, then use Auto-theme from image.'
    }
  } else if (!hasThumb && thumbnailIsLinked) {
    note = 'Linked thumbnail images are not used for colors. The board background image can still make a theme.'
  }
  return (
    <div className="auto-theme-image" data-auto-theme="image">
      <strong>Auto-theme from image</strong>
      <p className="muted">
        Build a color theme from this board's thumbnail or background image. It updates automatically if you replace that image.
      </p>
      <div className="auto-theme-actions">
        <button
          type="button"
          className="primary auto-theme-main"
          data-auto-theme-main="true"
          disabled={disabled || neither}
          onClick={() => {
            if (neither) return
            if (both) {
              const next = document.querySelector<HTMLButtonElement>('[data-auto-theme-source="thumbnail"]')
              next?.focus()
              return
            }
            apply(hasThumb ? 'thumbnail' : 'background')
          }}
        >
          Auto-theme from image
        </button>
        <button
          type="button"
          className={value === 'thumbnail' ? 'ghost auto-theme-source on' : 'ghost auto-theme-source'}
          data-auto-theme-source="thumbnail"
          disabled={disabled || !hasThumb}
          aria-pressed={value === 'thumbnail'}
          onClick={() => apply('thumbnail')}
        >
          Board thumbnail
        </button>
        <button
          type="button"
          className={value === 'background' ? 'ghost auto-theme-source on' : 'ghost auto-theme-source'}
          data-auto-theme-source="background"
          disabled={disabled || !hasBg}
          aria-pressed={value === 'background'}
          onClick={() => apply('background')}
        >
          Board background
        </button>
      </div>
      {note && (
        <p className="muted auto-theme-note" data-auto-theme-note="true">
          {note}
        </p>
      )}
      {value === 'thumbnail' && hasThumb && <p className="muted">Using colors from the board thumbnail.</p>}
      {value === 'background' && hasBg && <p className="muted">Using colors from the board background.</p>}
    </div>
  )
}
