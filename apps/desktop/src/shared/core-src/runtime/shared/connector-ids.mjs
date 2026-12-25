export const CONNECTOR_IDS = new Set([
  'airtable',
  'confluence',
  'dropbox',
  'gmail',
  'google-calendar',
  'google-drive',
  'hugging-face',
  'jira',
  'linear',
  'notion',
  'postgres',
  'sentry',
  'stripe',
  'supabase',
  'trello',
  'vercel',
]);

export function isCatalogConnectorId(id) {
  return typeof id === 'string' && CONNECTOR_IDS.has(id);
}
