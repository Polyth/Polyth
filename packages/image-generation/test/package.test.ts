import assert from "node:assert/strict";
import test from "node:test";
import { createCapabilityContributionRegistry } from "@polyth/harness-runtime";
import { bindPackageServices, createServerServiceRegistry, serverServiceKey, type ServerPackageHost } from "@polyth/plugins";
import { imageSkill } from "../src/agentSkill.ts";
import registerPackage from "../src/serverEntry.ts";

const hostWith = (capabilities?: ReturnType<typeof createCapabilityContributionRegistry>) => {
  const services = createServerServiceRegistry();
  if (capabilities) services.provide(serverServiceKey("harness.capabilities"), capabilities);
  return { pluginId: "image-generation", services: bindPackageServices(services, "image-generation") } as unknown as ServerPackageHost;
};

test("enable registers the tool and skill; disable removes them", async () => {
  const capabilities = createCapabilityContributionRegistry();
  const value = registerPackage(hostWith(capabilities));
  await value.onEnable?.();
  await value.onEnable?.();
  assert.deepEqual(capabilities.list().map((item) => item.descriptor.id).sort(), [
    "image-generation.generate", "image-generation.skill.images",
  ]);
  const skill = capabilities.list().find((item) => item.descriptor.kind === "skill")?.descriptor;
  assert.equal(skill?.kind === "skill" ? skill.name : null, "polyth-images");
  await value.onDisable?.();
  assert.equal(capabilities.list().length, 0);
  assert.deepEqual(value.remoteAccess, { routeScopes: ["image-generation"], http: [] });
  await value.onEnable?.();
  assert.equal(capabilities.list().length, 2);
  await value.onDisable?.();
});

test("failed enable leaves nothing registered", () => {
  const value = registerPackage(hostWith());
  assert.throws(() => value.onEnable?.(), /not provided/);
});

test("skill is deployment-scoped and tells the agent not to retry a refusal", () => {
  assert.equal(imageSkill.descriptor.scope, "deployment");
  assert.equal(imageSkill.descriptor.kind === "skill" ? imageSkill.descriptor.name : "", "polyth-images");
  assert.match(imageSkill.descriptor.kind === "skill" ? imageSkill.descriptor.instructions : "", /Do not send the same prompt again\./);
});
