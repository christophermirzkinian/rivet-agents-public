/**
 * GET /api/passkeys: each saved passkey, oldest first. `key` is a hash of the credential id, never the id;
 * `current` marks the one that made the caller's session; `addedFrom` is the key of the listed passkey whose sign-in
 * added it, "removed" when that passkey has since been removed, or null; `lastRemovable` when another way in (an enrolment link not yet used) lets the only one go;
 * `unlinked` counts live sign-ins that name no passkey, which no remove ends.
 */
export interface PasskeysResponse {
  passkeys: { key: string; addedAt: string; lastUsedAt: string | null; current: boolean; addedFrom: string | null }[];
  lastRemovable: boolean;
  unlinked: number;
}
