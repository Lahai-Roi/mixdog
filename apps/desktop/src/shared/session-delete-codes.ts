/** The core still lists the session it was asked to delete (delete.rs `not_deleted`). */
export const SESSION_NOT_DELETED = 'SESSION_NOT_DELETED';
/** A delete of archived sessions only (`ifArchived`) named one that is not archived. */
export const SESSION_NOT_ARCHIVED = 'SESSION_NOT_ARCHIVED';
/** Such a delete named one with work in progress: it stays, and its work goes on. */
export const SESSION_AT_WORK = 'SESSION_AT_WORK';
/** The chat of a deleted bot was to go for good, and the bot was restored meanwhile: both stay (delete.rs `bot_restored`). */
export const SESSION_BOT_RESTORED = 'SESSION_BOT_RESTORED';
