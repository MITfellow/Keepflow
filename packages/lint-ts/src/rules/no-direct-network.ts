import type { Rule } from "eslint";
import { identifierName, memberParts } from "../ast.js";

const HTTP_OBJECTS = new Set(["http", "https"]);
const HTTP_METHODS = new Set(["request", "get"]);
const NET_OBJECTS = new Set(["net", "tls"]);
const NET_METHODS = new Set(["connect", "createConnection"]);
const SOCKET_CONSTRUCTORS = new Set([
  "WebSocket",
  "XMLHttpRequest",
  "XMLSocket",
]);

/**
 * L-NET, 06 §8.1.
 *
 * Agent code has zero ambient network authority (06 §3.1): every external
 * call must go through the host-mediated `ctx.tools` / `ctx.model` surface
 * so the egress guard, taint gates, and audit logging apply. Flags bare
 * `fetch(...)`, `http(s).request/get(...)`, `net`/`tls` connection helpers,
 * and `WebSocket` / `XMLHttpRequest` / `XMLSocket` construction (call or
 * `new`). Best-effort name matching (M3): the object identifier must be
 * literally `http`/`https`/`net`/`tls` as written, and aliases
 * (`const f = fetch`) are not traced.
 */
export const noDirectNetwork: Rule.RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Ban direct network access (fetch, http(s).request, raw sockets, WebSocket/XMLHttpRequest) in agent code; use ctx.tools or ctx.model so egress guard, taint and audit apply (06 §3.1, L-NET).",
    },
    schema: [],
    messages: {
      directNetwork:
        "Do not use {{api}} in agent code: direct network access bypasses the host egress guard, taint gates and audit log. Use ctx.tools or ctx.model instead.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const parts = memberParts(node.callee);
        if (parts !== null) {
          if (
            parts.objectName !== null &&
            parts.propertyName !== null &&
            ((HTTP_OBJECTS.has(parts.objectName) &&
              HTTP_METHODS.has(parts.propertyName)) ||
              (NET_OBJECTS.has(parts.objectName) &&
                NET_METHODS.has(parts.propertyName)))
          ) {
            context.report({
              node,
              messageId: "directNetwork",
              data: { api: `${parts.objectName}.${parts.propertyName}()` },
            });
          }
          return;
        }
        const name = identifierName(node.callee);
        if (name === "fetch") {
          context.report({
            node,
            messageId: "directNetwork",
            data: { api: "fetch()" },
          });
        } else if (name !== null && SOCKET_CONSTRUCTORS.has(name)) {
          context.report({
            node,
            messageId: "directNetwork",
            data: { api: `${name}()` },
          });
        }
      },
      NewExpression(node) {
        const name = identifierName(node.callee);
        if (name !== null && SOCKET_CONSTRUCTORS.has(name)) {
          context.report({
            node,
            messageId: "directNetwork",
            data: { api: `new ${name}()` },
          });
        }
      },
    };
  },
};
