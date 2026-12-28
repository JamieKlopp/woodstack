import { useSyncExternalStore } from 'react'
import { CORE_APP_NAME, getBranding, subscribeBranding } from '../shared/branding'
import { asset } from './api'

/** Current branding, re-rendering when an admin changes the installation label or enterprise logo. */
export function useBranding() {
  return useSyncExternalStore(subscribeBranding, getBranding, getBranding)
}

/**
 * Woodstack logo. Always draws the adaptive T1 Architectural Slab mark and the "Woodstack" wordmark in the W1 Geist
 * SemiBold style. An enterprise installation can add its own logo and installation label, which appear
 * beside the Woodstack brand (never in place of it).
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
      {/* T1 Architectural Slab mark, adaptive: only the top signal bar follows the active accent
          (--brand-signal on light surfaces, --brand-signal-dark on dark surfaces; Coral-Rose by default).
          The lower bars follow the wordmark color: Carbon #111318 on light surfaces, White #FFFFFF on dark. */}
      <svg className="wp-mark" viewBox="0 0 512 512" aria-hidden="true" focusable="false">
        <rect className="signal" x="52" y="81" width="272" height="94" rx="10" />
        <rect className="bar" x="120" y="209" width="340" height="94" rx="10" />
        <rect className="bar" x="52" y="337" width="340" height="94" rx="10" />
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
