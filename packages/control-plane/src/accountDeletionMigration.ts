// Append-only v16: a deleted account. Its principal and name stay, because
// chats other people can read and the audit log still point at them, but
// nothing that signs in, belongs or is listed does. deleted_at_ms marks it;
// identity hides such an account and refuses every change to it.
export const accountDeletionMigration = String.raw`
ALTER TABLE users ADD COLUMN deleted_at_ms INTEGER;
`;
