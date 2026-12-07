import {
  seedProviderReadinessHistoryFixture,
  type SeedProviderReadinessHistoryFixtureOptions,
} from "#e2e/helpers/provider-readiness-history-fixture";

export const NAV_HISTORY_SESSION = "sess_e2e_turn_navigator_history";
export const NAV_HISTORY_COUNT = 64;
export const navHistoryPrompt = (turn: number) => `E2E navigation history — turn ${turn}.`;

export async function seedTurnNavigatorHistory(
  options: SeedProviderReadinessHistoryFixtureOptions,
) {
  const turns = Array.from({ length: NAV_HISTORY_COUNT }, (_, i) => ({
    userText: navHistoryPrompt(i + 1),
    assistantText: `Completed turn ${i + 1}.`,
  }));
  await seedProviderReadinessHistoryFixture({
    ...options,
    history: {
      sessionId: NAV_HISTORY_SESSION,
      title: "E2E turn navigation history",
      ...turns[0]!,
      additionalTurns: turns.slice(1),
      assistantInputTokens: 0,
      assistantOutputTokens: 0,
      modelId: "missing-model",
      runtimeProviderId: "missing-provider",
      taskProviderId: "glm",
    },
  });
}
