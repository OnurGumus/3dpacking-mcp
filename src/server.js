/**
 * The tool, the wording the model sees, and how a result is read back.
 *
 * Extracted from index.js when the HTTP transport arrived. Both entry points build
 * their server from here, because the interesting content of this package is not the
 * transport -- it is `renderFailure` knowing that a plan limit is an offer rather than
 * an error, and `renderSuccess` knowing that a link to a picture beats the coordinates
 * of empty space. Two copies of that would drift, and the copy that drifted would be
 * the one a hosted caller got.
 *
 * `createServer` takes credentials rather than reading the environment, because over
 * HTTP they arrive per caller: stdio has one user for the life of the process, a
 * hosted endpoint has one per session.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import { pack, SIGNUP_URL, UPGRADE_URL, MAX_PROMPT } from "./api.js";
import { VIEW_LISTING, VIEW_URI, isViewUri, viewContents } from "./view.js";

/**
 * The mark, for clients that show a connector's icon. Claude finds the site's favicon on
 * its own; ChatGPT showed a blank circle, so the server says it outright. Absolute URLs,
 * because a client resolves them outside any page of ours.
 */
const ICONS = [
  { src: "https://3dpack.ing/assets/icons/mark-512.png", mimeType: "image/png", sizes: ["512x512"] },
  { src: "https://3dpack.ing/assets/icons/mark.svg", mimeType: "image/svg+xml", sizes: ["any"] },
];

export const SERVER_INFO = {
  name: "3dpacking",
  title: "3DPACK.ING",
  version: "0.3.0",
  websiteUrl: "https://3dpack.ing",
  icons: ICONS,
};

/**
 * How a caller gets off the demo account, which depends on how they connected.
 *
 * The stdio install reads environment variables; a hosted caller has none to set. A
 * claude.ai connector told to "set THREEDPACKING_API_KEY" has nowhere to put it, so
 * each entry point hands `createServer` the instruction its own callers can follow.
 */
export const KEY_SETUP_ENV = "set THREEDPACKING_API_KEY and THREEDPACKING_USERNAME";
export const KEY_SETUP_HOSTED =
  "connect to https://3dpack.ing/mcp with no key and sign in with your account when asked -- or send an " +
  "API key as an X-API-Key header with ?username=<your account email> in the URL";

export const PACK_TOOL = {
  name: "pack_shipment",
  title: "Pack a shipment into containers or trucks",
  icons: ICONS,
  // Hosts that support MCP Apps (Claude) draw the 3D plan under the answer; the rest
  // ignore this and relay the text, which carries the same link.
  _meta: { ui: { resourceUri: VIEW_URI } },
  // Explicit, because both app directories reject a tool that leaves them to defaults.
  // Not read-only: a pack saves the load plan to the user's account and uses a pack from
  // their allowance. Not destructive and not open-world: it only ever adds to that
  // private account, and publishes or sends nothing.
  annotations: {
    title: "Pack a shipment into containers or trucks",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  description:
    "Work out how a shipment fits into shipping containers, trucks or pallets, using a real 3D bin-packing solver. " +
    "Describe the cargo in plain English -- quantities, dimensions, weights, and any constraints such as fragile, " +
    "non-tiltable, max stack height or a preferred container type -- and get back which containers are needed, how " +
    "full each one is, anything that did not fit, and a link to an interactive 3D load plan.\n\n" +
    "For grouped loads, include each row's Division, DC prefix and PO when available. If the user permits it, " +
    "say 'adjacent POs may share stacks at their boundaries' to keep each PO together while sharing space. " +
    "Otherwise request separate blocks.\n\n" +
    "For same-row stacks, say 'self-stack only' on that cargo line. Only copies from that line can go on top. " +
    "Add 'keep at bottom as a group' if each stack must start on the floor. Keep separate rows separate, even " +
    "with identical sizes. Plain 'keep at bottom' puts every piece on the floor. Plain 'non-stackable' allows " +
    "nothing on top. Preserve any layer and weight limits.\n\n" +
    "Call this for any question about how many items, boxes, crates or pallets fit in a container, truck or on " +
    "a pallet, or which or how many containers a shipment needs -- including ones that look like simple " +
    "arithmetic or common knowledge, such as how many euro pallets fit in a 20 ft container. Floor-area and " +
    "volume estimates ignore orientation, stacking and weight limits and the container's real internal size, " +
    "and overstate what fits by a wide margin on real cargo; the solver accounts for all of them.\n\n" +
    "For cargo that must not overhang -- drums, glass, anything that must stay level -- set `stability`. It is the " +
    "one constraint the prompt cannot express, because it governs how the solver stacks rather than what is being " +
    "shipped.",
  inputSchema: {
    type: "object",
    properties: {
      prompt: {
        type: "string",
        description:
          "The shipment, in plain English. Include quantities, dimensions with units, and weights if known. " +
          'Examples: "Pack 50 boxes of 60x40x30 cm into a 20ft container"; ' +
          '"Load 30 fragile boxes 80x60x40cm, max stack 3, into a 20ft container"; ' +
          '"12 crates 100x80x60 cm, self-stack only, keep at bottom as a group, max 2 high, in a 20ft container"; ' +
          '"Ship mixed pallets: 10x euro pallets, 15x US pallets, best container mix". ' +
          `Truncated at ${MAX_PROMPT} characters.`,
      },
      speed: {
        type: "string",
        enum: ["fast", "normal", "thorough"],
        description:
          "How hard the solver should look for a better arrangement. Omit to let it choose. " +
          "Use 'fast' for a quick feasibility check, 'thorough' when the packing quality matters.",
      },
      stability: {
        type: "integer",
        minimum: 75,
        maximum: 100,
        description:
          "How much of a box must rest on what is underneath it, as a percentage of its own footprint. " +
          "Omit for the standard rule of 75, which allows a quarter of a box to overhang and packs the most. " +
          "Raise it for cargo that must not lean -- drums, glass, anything top-heavy -- and use 100 when every " +
          "stacked box has to sit fully supported. A higher value is steadier and fits fewer items, so expect " +
          "more containers or more left over.",
      },
    },
    required: ["prompt"],
  },
};

/** Renders a result the way a person would want it read back to them. */
function renderSuccess(data, { truncated }, credentials, noticeState, keySetup) {
  const lines = [];

  if (data.containersUsed === 0) {
    lines.push("The solver returned no containers. Try restating the shipment with explicit dimensions and units.");
    return lines.join("\n");
  }

  const containersText = `${data.containersUsed} container${data.containersUsed === 1 ? "" : "s"}`;
  const loaded = data.containers.reduce((n, c) => n + (c.itemsLoaded ?? 0), 0);
  const verdict = data.maxMode
    ? `At most ${loaded} item${loaded === 1 ? "" : "s"} fit in ${containersText}. This was a "how many fit" run: ` +
      "the solver filled the space instead of packing a fixed quantity, so it reports no leftovers. " +
      "If the user named a quantity, compare it with this number."
    : data.everythingFits
      ? `Everything fits: ${containersText}.`
      : `${data.unpacked.total} item${data.unpacked.total === 1 ? "" : "s"} did not fit into ${containersText}.`;
  lines.push(verdict, "");

  for (const c of data.containers) {
    const d = c.internalDimensionsCm;
    const label = c.type ? `${c.type}` : `Container ${c.index}`;
    const dims = d.length ? ` (${d.length} x ${d.width} x ${d.height} cm internal)` : "";
    lines.push(`${label}${dims}`);
    lines.push(`  items: ${c.itemsLoaded}`);

    const breakdown = Object.entries(c.itemBreakdown ?? {});
    if (breakdown.length) {
      lines.push(`  of which: ${breakdown.map(([k, v]) => `${v}x ${k}`).join(", ")}`);
    }

    const usage = [];
    if (c.volumeUsedPercent != null) usage.push(`volume ${c.volumeUsedPercent}%`);
    if (c.weightUsedPercent) usage.push(`weight ${c.weightUsedPercent}%`);
    if (usage.length) lines.push(`  used: ${usage.join(", ")}`);
    if (c.emptyPocketCount) lines.push(`  ${c.emptyPocketCount} empty gaps left`);
    lines.push("");
  }

  if (data.sections?.length) {
    lines.push(data.sections.some((section) => section.sharedBoundaries)
      ? "Loading order from the front wall to the doors. Neighbouring sections may share a stack at their boundary."
      : "Loading order from the front wall to the doors. Each section has its own block.");
    for (const sec of data.sections) {
      const names = (sec.items ?? []).join(", ");
      const short = sec.loaded < sec.asked ? ` -- ${sec.asked - sec.loaded} not loaded` : "";
      lines.push(`  ${sec.order}. ${names}: ${sec.loaded} of ${sec.asked} cartons${short}`);
    }
    if (data.sectionsUnkeyed?.length) {
      lines.push(
        `  Not sorted into a section, because the list gave no Division, DC or PO for them; loaded together at the doors: ${data.sectionsUnkeyed.join(", ")}`,
      );
    }
    lines.push("");
  }

  if (data.unpacked.total > 0) {
    const b = Object.entries(data.unpacked.breakdown ?? {});
    if (b.length) lines.push(`Did not fit: ${b.map(([k, v]) => `${v}x ${k}`).join(", ")}`, "");
  }

  if (data.resultUrl) {
    lines.push(`Interactive 3D load plan: ${data.resultUrl}`);
    lines.push("(Open it to rotate the load, drag items and export the plan.)");
  }

  if (truncated) {
    lines.push("", `Note: the description was longer than ${MAX_PROMPT} characters and was truncated, so anything after that point was not planned.`);
  }

  // Said once per session, not once per call. The demo account is real and shared,
  // and a caller should know that before they put it in front of a customer -- but
  // repeating it on every pack turns a useful notice into noise the model starts
  // relaying verbatim. `noticeState` is per-server-instance, which is per-process on
  // stdio and per-session over HTTP.
  if (credentials.isDemo && !noticeState.given) {
    noticeState.given = true;
    lines.push(
      "",
      "---",
      "This ran on the shared demo account, which everybody trying this server shares. It packs up to " +
        "500 boxes at a time, and what else it will do depends on the allowance left on it that day, so " +
        `treat it as a trial rather than as a plan. For limits of your own, sign up at ${SIGNUP_URL} ` +
        `and ${keySetup}.`,
    );
  }

  return lines.join("\n");
}

/** Renders a failure as something to do next rather than a stack trace. */
function renderFailure(failure, credentials, keySetup) {
  switch (failure.kind) {
    case "plan_limit":
      // Not an error. The user asked for something real that their plan does not
      // cover, and the useful response is the offer, not an apology.
      return [
        `That pack needs a paid plan: ${failure.detail}`,
        "",
        credentials.isDemo
          ? "This ran on the shared demo account, whose allowance is shared with everyone else trying this " +
            "server. A key of your own gets your plan's limits instead."
          : "The account this key belongs to is on the free plan.",
        "",
        // Information, not a checkout: the ChatGPT directory allows a link to a page that
        // describes the plans and refuses one that starts a purchase.
        `See the plans: ${UPGRADE_URL}`,
        // Only when the refusal was actually about several containers. It used to be
        // offered for every plan limit, which sent a caller who had been refused for
        // sending too many boxes off to rewrite a container choice that was never the
        // problem.
        ...(/container/i.test(failure.detail ?? "")
          ? [
              "",
              "In the meantime, this will work if you pack into a single named container -- " +
                'for example "into a 40ft high cube" rather than "the best mix of 40ft and 20ft".',
            ]
          : []),
      ].join("\n");

    case "rejected_or_out_of_credit":
      return [
        `The API rejected the credentials or the account is out of credit: ${failure.detail}`,
        "",
        `Check the key and username, or see the plans: ${UPGRADE_URL}`,
      ].join("\n");

    case "no_credentials":
      return [
        "No API key reached the service.",
        "",
        `To use your own account, ${keySetup}. Send neither to use the demo account. Sign up at ${SIGNUP_URL}`,
      ].join("\n");

    case "bad_request": {
      // The API's own 400 is almost always the key-without-username case, and saying
      // so saves a round of guessing. But this kind also covers local validation --
      // an empty prompt -- and telling someone about credentials when they simply
      // did not describe a shipment is worse than saying nothing.
      const aboutCredentials = /username|api ?key/i.test(failure.detail ?? "");
      return [
        `The request was rejected: ${failure.detail}`,
        ...(aboutCredentials
          ? ["", "The API needs an API key and a username together, or neither."]
          : ["", "Describe the cargo with quantities, dimensions and units -- for example " +
             '"Pack 50 boxes of 60x40x30 cm into a 20ft container".']),
      ].join("\n");
    }

    case "timeout":
      return failure.detail;

    case "blocked":
      return [
        `The request never reached 3dpack.ing. ${failure.detail}`,
        "",
        "This is a network problem between you and the service, not a problem with the shipment. " +
          "Check any proxy, VPN or egress allowlist for 3dpack.ing.",
      ].join("\n");

    default:
      return [
        `The solver failed: ${failure.detail || "unknown error"}`,
        "",
        "Try restating the shipment with explicit dimensions and units.",
      ].join("\n");
  }
}

function failureIsFault(kind) {
  return kind === "server_error" || kind === "timeout" || kind === "blocked";
}

/**
 * A server bound to one caller's credentials.
 *
 * One instance per stdio process, one per HTTP session. The notice state lives on the
 * instance for that reason -- a hosted endpoint sharing it across callers would tell
 * the second caller about a demo notice the first one already saw.
 */
export function createServer(credentials, keySetup = KEY_SETUP_ENV, via = "mcp-local", writeToolOutcome) {
  const server = new Server(SERVER_INFO, { capabilities: { tools: {}, resources: {} } });
  const noticeState = { given: false };

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [PACK_TOOL] }));

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [VIEW_LISTING] }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    if (!isViewUri(request.params.uri)) throw new Error(`Unknown resource: ${request.params.uri}`);
    return viewContents(request.params.uri);
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const startedAt = performance.now();
    let outcome = "error";
    let errorKind = "unexpected_error";

    try {
      if (request.params.name !== PACK_TOOL.name) {
        errorKind = "unknown_tool";
        return {
          isError: true,
          content: [{ type: "text", text: `Unknown tool: ${request.params.name}` }],
        };
      }

      const { prompt, speed, stability } = request.params.arguments ?? {};
      const result = await pack({ prompt, speed, stability, credentials, client: server.getClientVersion(), via });

      if (result.ok) {
        const reply = {
          content: [{ type: "text", text: renderSuccess(result.data, result, credentials, noticeState, keySetup) }],
          // For the 3D view only. `_meta` reaches the view and not the model --
          // `structuredContent` would reach both, and a large load's placements are
          // thousands of numbers no answer needs. The text above carries the link.
          _meta: {
            "ing.3dpack/resultUrl": result.data.resultUrl,
            ...(result.data.plan ? { "ing.3dpack/plan": result.data.plan } : {}),
          },
        };
        outcome = "success";
        errorKind = null;
        return reply;
      }

      // A plan limit is reported as ordinary content, not `isError`. It is a true and
      // actionable answer, and flagging it as an error is what makes an assistant
      // apologise for the service instead of relaying the offer.
      const isError = failureIsFault(result.failure.kind);
      const reply = { isError, content: [{ type: "text", text: renderFailure(result.failure, credentials, keySetup) }] };
      outcome = isError ? "error" : "rejected";
      errorKind = result.failure.kind;
      return reply;
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Could not reach 3dpack.ing: ${error.message}. The service may be down, or the network may be blocked.`,
          },
        ],
      };
    } finally {
      if (writeToolOutcome) {
        try {
          writeToolOutcome({
            event: "mcp_tool_outcome",
            tool: request.params.name === PACK_TOOL.name ? PACK_TOOL.name : "unknown",
            outcome,
            error_kind: errorKind,
            duration_ms: Math.round(performance.now() - startedAt),
          });
        } catch {
          // Telemetry must not change the tool result.
        }
      }
    }
  });

  return server;
}
