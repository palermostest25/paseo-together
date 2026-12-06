import test from "node:test";
import assert from "node:assert/strict";
import { can, type Principal, type SpaceInfo } from "../src/policy.ts";
import { FailureLimiter } from "../src/ratelimit.ts";
import { injectDock } from "../src/proxy.ts";
import { hashPassword, verifyPassword, validatePasswordPolicy, hashToken, newToken } from "../src/crypto.ts";

const sam: Principal = { userId: 1, role: "admin", disabled: false };
const jay: Principal = { userId: 2, role: "member", disabled: false };
const personal: SpaceInfo = { id: 1, kind: "personal", ownerUserId: 1, archived: false };
const shared: SpaceInfo = { id: 2, kind: "shared", ownerUserId: 1, archived: false };

test("personal space: only the owner; admin role grants nothing", () => {
  assert.equal(can(sam, personal, "owner", "space.use"), true);
  assert.equal(can(jay, personal, null, "space.use"), false);
  assert.equal(can({ ...jay, role: "admin" }, personal, null, "space.use"), false, "admin is not implicit access");
  assert.equal(can(jay, personal, "editor", "space.use"), false, "stray membership row cannot open someone's personal space");
  assert.equal(can(sam, personal, "owner", "space.members.manage"), true);
  assert.equal(can(jay, personal, "editor", "space.members.read"), false);
});
test("shared space: roles", () => {
  assert.equal(can(jay, shared, null, "space.use"), false);
  assert.equal(can(jay, shared, "editor", "space.use"), true);
  assert.equal(can(jay, shared, "editor", "space.members.manage"), false);
  assert.equal(can(jay, shared, "editor", "space.archive"), false);
  assert.equal(can(jay, shared, "owner", "space.members.manage"), true);
});
test("disabled users and archived spaces are denied", () => {
  assert.equal(can({ ...sam, disabled: true }, personal, "owner", "space.use"), false);
  assert.equal(can(sam, { ...shared, archived: true }, "owner", "space.use"), false);
});

test("scrypt password hashing: round trip, salts differ, wrong password rejected, long passphrases ok", async () => {
  const pw = "correct horse battery staple ".repeat(5);
  const h1 = await hashPassword(pw);
  const h2 = await hashPassword(pw);
  assert.notEqual(h1, h2);
  assert.ok(!h1.includes(pw));
  assert.equal(await verifyPassword(pw, h1), true);
  assert.equal(await verifyPassword(pw + "x", h1), false);
  assert.equal(await verifyPassword("x", "garbage"), false);
  assert.equal(validatePasswordPolicy("short"), "Password must be at least 12 characters.");
  assert.equal(validatePasswordPolicy(pw), null);
});
test("tokens: high entropy, hashed at rest", () => {
  const a = newToken();
  assert.ok(a.length >= 43);
  assert.notEqual(a, newToken());
  assert.notEqual(hashToken(a), a);
  assert.equal(hashToken(a), hashToken(a));
});
test("rate limiter locks after N failures, then expires; success resets", () => {
  let t = 0;
  const l = new FailureLimiter(3, 1000, 5000, () => t);
  for (let i = 0; i < 3; i++) l.fail("k");
  assert.ok(l.retryAfter("k") > 0);
  t = 5001;
  assert.equal(l.retryAfter("k"), 0);
  l.fail("k");
  l.success("k");
  l.fail("k");
  l.fail("k");
  assert.equal(l.retryAfter("k"), 0);
});

test("injectDock: before </body> when present, appended otherwise, never duplicated markup elsewhere", () => {
  assert.equal(injectDock("<body>a</body>"), '<body>a<script src="/_pt/dock.js" defer></script></body>');
  assert.equal(injectDock("<p>x</p>"), '<p>x</p><script src="/_pt/dock.js" defer></script>');
  assert.equal(injectDock("<body>$&</body>"), '<body>$&<script src="/_pt/dock.js" defer></script></body>', "replacement patterns in page content are not interpreted");
});
