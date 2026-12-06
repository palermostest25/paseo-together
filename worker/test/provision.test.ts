import test from "node:test";
import assert from "node:assert/strict";
import { parseRequest, allocatePort, unixUserFor, planProvision, defaultLayout, PORT_MIN } from "../src/provision.ts";

const good = (ref: string, kind: string) => JSON.stringify({ ref, kind, owner: "whoever", requestedAt: 1 });

test("accepts exactly what the gateway generates", () => {
  assert.deepEqual(parseRequest("u-0123456789.json", good("u-0123456789", "personal")), { ref: "u-0123456789", kind: "personal" });
  assert.deepEqual(parseRequest("s-abcdef0123.json", good("s-abcdef0123", "shared")), { ref: "s-abcdef0123", kind: "shared" });
});

test("rejects hostile or malformed requests (path traversal, shell metacharacters, mismatches, bad JSON)", () => {
  const bad: [string, string][] = [
    ["../../etc/passwd.json", good("../../etc/passwd", "personal")],
    ["u-0123456789.json;rm -rf.json", good("u-0123456789", "personal")],
    ["u-0123456789.json", good("u-0123456788", "personal")], // file name/body disagree
    ["u-0123456789.json", good("u-0123456789", "shared")], // prefix/kind disagree
    ["s-abcdef0123.json", good("s-abcdef0123", "personal")],
    ["u-0123456789.json", good("u-0123456789", "root")],
    ["u-0123456789.json", "{not json"],
    ["u-0123456789.json", "null"],
    ["U-0123456789.json", good("U-0123456789", "personal")],
    ["u-0123456789a.json", good("u-0123456789a", "personal")],
    ["u-$(id).json", good("u-$(id)", "personal")],
    [".u-0123456789.tmp", good("u-0123456789", "personal")],
  ];
  for (const [f, body] of bad) assert.equal(parseRequest(f, body), null, f);
});

test("unix user, port and plan are derived by the provisioner, never taken from the request", () => {
  assert.equal(unixUserFor("u-0123456789"), "pt-u-0123456789");
  assert.throws(() => unixUserFor("root"));
  assert.equal(allocatePort([]), PORT_MIN);
  assert.equal(allocatePort([PORT_MIN, PORT_MIN + 1]), PORT_MIN + 2);
  const plan = planProvision({ ref: "u-0123456789", kind: "personal" }, 18200, defaultLayout());
  const useradd = plan[0]!;
  assert.equal(useradd.cmd, "useradd");
  assert.ok(useradd.args.includes("--system") && useradd.args.at(-1) === "pt-u-0123456789");
  assert.ok(!useradd.args.some((a) => a.includes("sudo") || a.includes("wheel") || a === "--groups"), "no privileged group membership");
});
