import assert from "node:assert/strict";
import { test } from "node:test";
import {
  countCapabilities,
  visibleCountInventory,
} from "../shared/count-policy.ts";

// These are permission/serialization unit checks; live OMS permissions are
// established separately by authenticated device requests.
test("ordinary counters do not inherit inventory visibility", () => {
  assert.deepEqual(
    countCapabilities(["INVCOUNT_APP_VIEW", "INV_COUNT_CREATE"]),
    {
      canAccess: true,
      canCreate: true,
      canLogAdjustment: false,
      canSubmit: false,
      canDiscard: false,
      canPrestart: false,
      canPreview: false,
      canRelease: false,
      canViewOnHand: false,
    },
  );
  assert.deepEqual(visibleCountInventory(3, 10, false), {});
  assert.ok(
    !JSON.stringify(visibleCountInventory(3, 10, false)).includes("10"),
  );
});
test("store counters can create while QOH and preview stay permissioned", () => {
  assert.deepEqual(countCapabilities(["INVCOUNT_APP_VIEW"]), {
    canAccess: true,
    canCreate: true,
    canLogAdjustment: false,
    canSubmit: false,
    canDiscard: false,
    canPrestart: false,
    canPreview: false,
    canRelease: false,
    canViewOnHand: false,
  });
  assert.deepEqual(countCapabilities(["INV_CNT_VIEW_QOH"]), {
    canAccess: false,
    canCreate: false,
    canLogAdjustment: false,
    canSubmit: false,
    canDiscard: false,
    canPrestart: false,
    canPreview: false,
    canRelease: false,
    canViewOnHand: true,
  });
});
test("count admins have access to count and inventory visibility", () => {
  for (const permission of ["COMMON_ADMIN", "INV_COUNT_ADMIN"]) {
    assert.deepEqual(countCapabilities([permission]), {
      canAccess: true,
      canCreate: true,
      canLogAdjustment: true,
      canSubmit: true,
      canDiscard: true,
      canPrestart: true,
      canPreview: true,
      canRelease: true,
      canViewOnHand: true,
    });
  }
  assert.deepEqual(visibleCountInventory(3, 10, true), {
    onHand: 10,
    delta: -7,
  });
  assert.deepEqual(visibleCountInventory(3, null, true), {
    onHand: null,
    delta: null,
  });
});
test("cycle count review submission requires its own permission", () => {
  const result = countCapabilities([
    "INVCOUNT_APP_VIEW",
    "INV_COUNT_CREATE",
    "INV_COUNT_SUBMIT",
  ]);
  assert.equal(result.canSubmit, true);
  assert.equal(result.canViewOnHand, false);
});

test('discarding an entire count is reserved for count admins', () => {
  assert.equal(countCapabilities(["INV_COUNT_ADMIN"]).canDiscard, true);
  assert.equal(countCapabilities(["COMMON_ADMIN"]).canDiscard, true);
  assert.equal(countCapabilities(["INVCOUNT_APP_VIEW", "INV_COUNT_SUBMIT"]).canDiscard, false);
});

test("variance logging accepts the Ionic variance role independently of submit or inventory visibility", () => {
  const staff = countCapabilities(["INVCOUNT_APP_VIEW", "INV_COUNT_VAR_LOG"]);
  assert.equal(staff.canLogAdjustment, true);
  assert.equal(staff.canViewOnHand, false);
  assert.equal(countCapabilities(["INVCOUNT_APP_VIEW", "INV_COUNT_SUBMIT"]).canLogAdjustment, false);
});
