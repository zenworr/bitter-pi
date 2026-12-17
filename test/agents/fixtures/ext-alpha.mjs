// Two tools from a single extension, discovered by Pi from the fixture home.
import { Type } from "typebox";

export default function (pi) {
  for (const name of ["alpha_read", "alpha_write"]) {
    pi.registerTool({
      name,
      label: name,
      description: `Alpha extension tool ${name} (e2e fixture).`,
      parameters: Type.Object({}),
      async execute() {
        return { content: [{ type: "text", text: name }] };
      },
    });
  }
}
