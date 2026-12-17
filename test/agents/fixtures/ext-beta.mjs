// A second independent extension in the fixture home.
import { Type } from "typebox";

export default function (pi) {
  pi.registerTool({
    name: "beta_tool",
    label: "beta_tool",
    description: "Beta extension tool (e2e fixture).",
    parameters: Type.Object({}),
    async execute() {
      return { content: [{ type: "text", text: "beta_tool" }] };
    },
  });
}
