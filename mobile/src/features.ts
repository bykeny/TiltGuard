/**
 * Build-time feature flags.
 */

/**
 * Off for the MVP: there are no live payments, so no upgrade entry point is
 * shown and `/paywall` is unreachable. Entitlements and the purchase code stay
 * in place, so an account upgraded by webhook still shows as Pro.
 */
export const PAYMENTS_ENABLED: boolean = false;
