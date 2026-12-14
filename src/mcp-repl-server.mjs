#!/usr/bin/env node

import process from "node:process";
import { buildActionReceipt, formatShortReceiptFooter } from "./action-receipt.mjs";
import { attachDeliveryReceipt } from "./action-executor.mjs";
import { isWriteOutcomeUnknown } from "./ax-bridge.mjs";
import {
  REPL_MAX_RESULT_BYTES,
  detectMcpHost,
  isLocalHttpPreviewHost,
  isMainModule,
} from "./constants.mjs";
import { BrokerRpcClient } from "./broker-client.mjs";
import { requestOcr } from "./vision-ocr.mjs";
import { createLiveViewHintController, runJsonRpcStdioServer } from "./jsonrpc-stdio.mjs";
import {
  DEFAULT_REPL_TIMEOUT_MS,
  MAX_REPL_TIMEOUT_MS,
  getReplServerInstructions,
  getReplToolDefinitions,
  truncateMcpResultTo256KiB,
} from "./repl-schema.mjs";

export async function runReplMcpServer() {
  const broker = new BrokerRpcClient({ enableFallback: false });
  const hintCtrl = createLiveViewHintController({ broker });

  runJsonRpcStdioServer({
    serverInfo: { name: "codex-style-computer-use-repl", version: "1.1.6" },
    instructions: (_params, clientInfo) =>
      getReplServerInstructions({ host: detectMcpHost(process.env, clientInfo) }),
    onListTools: async (_params, _req, { clientInfo } = {}) => {
      const host = detectMcpHost(process.env, clientInfo);
      try {
        const res = await broker.request("repl/tools", { host }, { timeoutMs: 3000 });
        if (Array.isArray(res?.tools) && res.tools.length > 0) {
          return res;
        }
      } catch {}
      return { tools: getReplToolDefinitions({ host }) };
    },
    onCallTool: async (params, req, { signal, clientInfo }) => {
      if (params.name === "ocr") return requestOcr(broker, params.arguments, { source: "ai-repl", signal });
      if (signal?.aborted) {
        return {
          isError: true,
          content: [{ type: "text", text: "[CANCELLED] 请求已取消。" }],
        };
      }
      const host = detectMcpHost(process.env, clientInfo);
      const localPreviewHost = isLocalHttpPreviewHost(host);
      try {
        if (params.name === "js_reset") {
          return await broker.request("repl/reset", {}, { timeoutMs: 5000, signal });
        }
        if (params.name === "js") {
          let sidecarInfo = localPreviewHost
            ? await hintCtrl.resolveSidecarInfo({ host, signal })
            : null;
          const liveViewUrl = localPreviewHost ? hintCtrl.getLiveViewUrl(sidecarInfo) : "";
          const reqTimeout = params.arguments?.timeout_ms;
          const timeoutMs =
            Number.isInteger(reqTimeout) && reqTimeout > 0
              ? Math.min(reqTimeout, MAX_REPL_TIMEOUT_MS)
              : DEFAULT_REPL_TIMEOUT_MS;
          const rawResult = await broker.request(
            "repl/run",
            {
              code: params.arguments?.code,
              timeout_ms: timeoutMs,
              title: params.arguments?.title,
              requestMeta: req._meta ?? {},
              host,
              ...(liveViewUrl ? { liveViewUrl, t3LiveUrl: liveViewUrl } : {}),
            },
            {
              timeoutMs: Math.min(MAX_REPL_TIMEOUT_MS + 15_000, timeoutMs + 10_000),
              signal,
            }
          );
          if (localPreviewHost && rawResult && !rawResult.isError) {
            if (
              !sidecarInfo ||
              sidecarInfo.connectionEpoch !== Number(broker.connectionEpoch || 0)
            ) {
              sidecarInfo = await hintCtrl.resolveSidecarInfo({
                host,
                signal,
                forceRefresh: true,
              });
            }
          }
          const preparedHint =
            rawResult && !rawResult.isError
              ? hintCtrl.prepareHint({ host, info: sidecarInfo })
              : null;
          const finalResult = truncateMcpResultTo256KiB(rawResult, REPL_MAX_RESULT_BYTES, {
            pinnedTailItems: preparedHint ? [{ type: "text", text: preparedHint.text }] : [],
          });
          if (preparedHint) {
            hintCtrl.commitHint(preparedHint, finalResult);
          }
          return finalResult;
        }
        throw new Error(`Unsupported tool: ${params.name}`);
      } catch (err) {
        if (signal?.aborted || err?.aborted) {
          return {
            isError: true,
            ...(err?.deliveryState === "sent_unknown"
              ? { deliveryState: "sent_unknown", safeToRetry: false }
              : {}),
            content: [{ type: "text", text: "[CANCELLED] 请求已取消。" }],
          };
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (isWriteOutcomeUnknown(err)) {
          const v1 = buildActionReceipt({
            dispatch: "sent_unknown",
            effect: "not_checked",
            route: params?.name || undefined,
          });
          return attachDeliveryReceipt(
            {
              ...truncateMcpResultTo256KiB({
                isError: true,
                structuredContent: v1,
                content: [
                  {
                    type: "text",
                    text: `${msg}\n${formatShortReceiptFooter(v1)}`,
                  },
                ],
              }),
              code: "WRITE_OUTCOME_UNKNOWN",
              deliveryState: "sent_unknown",
              safeToRetry: false,
              fatal: true,
            },
            v1
          );
        }
        const text =
          err?.code === "BROKER_UNAVAILABLE" || /BROKER_UNAVAILABLE/u.test(msg)
            ? msg
            : `[REPL_RPC_ERROR] ${msg}`;
        return truncateMcpResultTo256KiB({
          isError: true,
          content: [{ type: "text", text }],
        });
      }
    },
    onClose: () => broker.close(),
  });
}

if (isMainModule(import.meta.url)) {
  runReplMcpServer().catch((err) => {
    console.error("[codex-style-computer-use-repl]", err);
    process.exit(1);
  });
}
