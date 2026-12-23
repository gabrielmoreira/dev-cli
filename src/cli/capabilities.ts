import { defineCommand } from "citty";
import { capabilities } from "../capabilities.ts";
import { ui } from "../ui.ts";

export const capabilitiesCommand = defineCommand({
  meta: {
    name: "capabilities",
    description: "List the features this dev offers to tools that drive it",
  },
  args: {
    json: { type: "boolean", description: "Output in structured JSON format" },
  },
  run({ args }) {
    const result = capabilities();
    ui.result({
      data: result,
      json: args.json,
      text: () => `dev ${result.devVersion}\nFeatures: ${result.features.join(", ")}`,
    });
    return 0;
  },
});
