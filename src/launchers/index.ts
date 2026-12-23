import { ui } from "../ui.ts";
import { defaultDeps, herdrLauncher, type HerdrDeps } from "./herdr.ts";
import { defaultTernDeps, ternLauncher } from "./tern.ts";
import { terminalLauncher } from "./terminal.ts";
import type { LaunchResult, Launcher, LauncherId } from "./types.ts";

export function createLauncher(
  id: LauncherId,
  context: { env: Record<string, string | undefined>; interactive: boolean },
): Launcher {
  if (id === "terminal") return terminalLauncher(context);
  if (id === "tern") return ternLauncher(defaultTernDeps(context.env));
  const chooser: HerdrDeps["interactions"] = {
    chooseSession: async (sessions) =>
      await ui.select({
        message: "Which HerdR session?",
        hint: "Choose the terminal session where dev starts or finds your agent.",
        options: sessions.map((session) => ({ label: session.name, value: session.name })),
      }),
  };
  return herdrLauncher(
    { insideHerdr: context.env.HERDR_ENV === "1", interactive: context.interactive },
    context.interactive ? { ...defaultDeps, interactions: chooser } : defaultDeps,
  );
}

export function describeTarget(result: LaunchResult): string {
  if (result.launcher === "tern") return "Tern";
  const session = result.target?.session;
  return session ? `HerdR session '${session}'` : "HerdR";
}
