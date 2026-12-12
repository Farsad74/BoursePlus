# BourseYar Firestore Security Specification

## 1. Data Invariants
1. A user account document `/users/{userId}` can only be created by the verified authenticated user matching `userId == request.auth.uid`, with `status == 'active'`, `role == 'user'` (unless bootstrap admin email is verified), and server timestamps `createdAt == request.time`, `updatedAt == request.time`.
2. Non-admin users can never read another user's `/users/{otherId}` document (PII isolation for emails) or list `/users`.
3. Non-admin users can never escalate `role` to `'admin'`, change `status` between `'active'` and `'disabled'`, mutate `uid` or `createdAt`, or delete any user document.
4. Only `isAdmin()` (verified bootstrap admin `farsad.zamani@gmail.com` or an active user with `role == 'admin'`) can list `/users`, activate/deactivate (`status`), change `role`, or delete another user's account and workspace.
5. An admin cannot delete their own `/users/{uid}` account.
6. A workspace document `/users/{userId}/workspace/settings` can only be read or written by its owner when their `/users/{userId}` document exists and has `status == 'active'` (Master Gate).
7. Workspace arrays are strictly bounded (`filters.size() <= 20`, `holdings.size() <= 80`) and `ownerId == userId` is immutable. Normal user workspaces contain NO API polling/quota settings.
8. Global API collector settings `/adminConfig/marketCollector` can ONLY be read, created, or updated by `isAdmin()`, and never contain raw API key secrets.

## 2. Dirty Dozen Adversarial Payloads
1. **Self-Admin Escalation on Create**: `{ uid: "u1", email: "u1@example.com", displayName: "Attacker", role: "admin", status: "active", createdAt: serverTime, updatedAt: serverTime }` -> DENIED (non-bootstrap user cannot set `role: "admin"`).
2. **Shadow Ghost Field on User Create**: `{ uid: "u1", ..., isSuperUser: true }` -> DENIED (`hasOnly` rejects extra field).
3. **Unverified Email Spoofing Admin**: Token with `email: "farsad.zamani@gmail.com"`, `email_verified: false` -> DENIED (`email_verified == true` required).
4. **Non-Admin User Status Self-Reactivation**: Disabled user `u1` sends `update({ status: "active", updatedAt: serverTime })` -> DENIED (`affectedKeys().hasOnly(['displayName', 'updatedAt'])` blocks `status`).
5. **Non-Admin Role Upgrade on Update**: User `u1` sends `update({ role: "admin", updatedAt: serverTime })` -> DENIED.
6. **Cross-User PII Read**: User `u1` calls `get(/users/u2)` or `list(/users)` -> DENIED.
7. **Disabled User Workspace Read/Write**: User `u1` (with `status == "disabled"`) reads or updates `/users/u1/workspace/settings` -> DENIED by Master Gate `isActiveUser(userId)`.
8. **Cross-User Workspace Spoof**: User `u1` creates `/users/u2/workspace/settings` with `ownerId: "u1"` -> DENIED (`isOwner(userId)`).
9. **Workspace Owner Reassignment**: User `u1` updates `/users/u1/workspace/settings` with `ownerId: "u2"` -> DENIED (`ownerId == existing().ownerId`).
10. **Oversized Filters Array (Denial of Wallet)**: User `u1` writes `filters` with 21 items -> DENIED (`filters.size() <= 20`).
11. **Non-Admin Access to API Collector Config**: Standard user `u1` tries `get` or `update` on `/adminConfig/marketCollector` -> DENIED (`isAdmin()` required).
12. **Insecure API URL Injection by Compromised Payload**: Write to `/adminConfig/marketCollector` with `apiUrl: "http://127.0.0.1/steal"` -> DENIED (`apiUrl.matches('^https://.*')`).
