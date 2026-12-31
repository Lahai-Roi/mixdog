export const COMPOSER_STYLES = ['simple', 'basic', 'detail'] as const;
export type ComposerStyle = (typeof COMPOSER_STYLES)[number];
