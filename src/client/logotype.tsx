import { useSyncExternalStore } from 'react'
import { CORE_APP_NAME, getBranding, subscribeBranding } from '../shared/branding'
import { asset } from './api'

/** Current branding, re-rendering when an admin changes the installation label or enterprise logo. */
export function useBranding() {
  return useSyncExternalStore(subscribeBranding, getBranding, getBranding)
}

/**
 * Woodstack logo. Always draws the adaptive W-Joinery Monogram (Brand Kit v2, Direction B) and the unboxed
 * "Woodstack" wordmark in Geist SemiBold (-0.032em). An enterprise installation can add its own logo and
 * installation label, which appear beside the Woodstack brand (never in place of it).
 */
export function WaypointLogotype({
  tone = 'light',
  className = '',
  variant = 'horizontal',
}: {
  tone?: 'light' | 'dark'
  className?: string
  randomSpin?: boolean
  variant?: 'horizontal' | 'stacked'
}) {
  const brand = useBranding()
  const label = brand.instanceLabel?.trim() || null
  const enterpriseLogo = brand.instanceLogoUrl
  const coBranded = !!(label || enterpriseLogo)
  const cls =
    'wp-logotype wp-' + variant + ' wp-' + tone + (coBranded ? ' wp-cobranded' : '') + (className ? ' ' + className : '')
  const aria = label ? CORE_APP_NAME + ' · ' + label : CORE_APP_NAME
  return (
    <span className={cls} role="img" aria-label={aria}>
      {/* W-Joinery Monogram, adaptive (locked 40px perpendicular diagonal joinery seam, viewBox 0 0 512 512).
          The left truss (.ws-truss) follows currentColor: Carbon #111318 on light surfaces, White #FFFFFF on dark.
          The rising signal beam (.ws-signal) follows var(--ws-accent, #F43F5E), bound to the active accent
          palette's signal color for the surface (--brand-signal on light, --brand-signal-dark on dark). */}
      <svg className="wp-mark" viewBox="0 0 512 512" fill="none" aria-hidden="true" focusable="false">
        <polygon
          className="ws-truss"
          points="35,96 109,96 164,287.3 219,96 293,96 327.2,214.9 290.2,343.6 256,224.7 201,416 127,416"
          fill="currentColor"
        />
        <polygon className="ws-signal" points="403,96 477,96 385,416 311,416" fill="var(--ws-accent, #F43F5E)" />
      </svg>
      <span className="wp-word" aria-hidden="true">
        {CORE_APP_NAME}
      </span>
      {coBranded && (
        <span className="wp-cobrand" aria-hidden="true">
          <span className="wp-cobrand-sep">/</span>
          {enterpriseLogo && <img className="wp-instance-logo" src={asset(enterpriseLogo)} alt="" draggable={false} />}
          {label && (
            <span className="wp-instance-label" title={label}>
              {label}
            </span>
          )}
        </span>
      )}
    </span>
  )
}

export const WoodstackLogotype = WaypointLogotype
