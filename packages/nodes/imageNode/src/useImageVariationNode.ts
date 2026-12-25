import { inject, nextTick } from "vue";
import { useNode, useVueFlow } from "@vue-flow/core";
import { calcDefaultMediaWidth, defaultImageRatio, mediaChrome, parseAspectRatio, titleBarHeight } from "@toonflow/nodes-scaffold/runtime";
import { savedMediaSize } from "@toonflow/node-shared/mediaThumbnail";
import type { ImageInpaint } from "./imageInpaint";

const standardRatios = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"];

function nearestRatio(aspect: number) {
  return standardRatios.toSorted((left, right) => Math.abs(Math.log(parseAspectRatio(left) / aspect)) - Math.abs(Math.log(parseAspectRatio(right) / aspect)))[0]!;
}

export function useImageVariationNode() {
  const { id, node } = useNode();
  const { addNodes, addEdges, removeNodes, findNode, getNodes, nodeTypes } = useVueFlow();
  const batchHistory = inject<(action: () => Promise<void>) => Promise<void>>("batchCanvasHistory", action => action());

  return async function createVariation(input: { label: string; prompt: string; model: string; size: string; ratio: string; nodeId?: string; inpaint?: ImageInpaint; sourceSize?: { width: number; height: number } }, signal?: AbortSignal) {
    const type = "remote-imageGenerationNode";
    signal?.throwIfAborted();
    if (!nodeTypes?.value?.[type]) throw new Error("请先启用图片生成节点插件");
    if (findNode(id) !== node) throw new Error("原节点已变化，请重新操作");
    const nodeId = input.nodeId ?? crypto.randomUUID();
    const edgeId = crypto.randomUUID();
    const { label, prompt, model, size, ratio } = input;
    const outputImage = (node.data as { outputs?: { image?: { dataType?: string; value?: { url?: unknown } } } }).outputs?.image;
    const sourceUrl = outputImage?.dataType === "IMAGE" && typeof outputImage.value?.url === "string" ? outputImage.value.url : undefined;
    const sourceSize = input.sourceSize ?? savedMediaSize(node.data, sourceUrl);
    const sourceWidth = sourceSize && sourceSize.width > 0 ? sourceSize.width : 0;
    const sourceHeight = sourceSize && sourceSize.height > 0 ? sourceSize.height : 0;
    const sourceAspect = sourceWidth > 0 && sourceHeight > 0 ? sourceWidth / sourceHeight : 0;
    // 局部重绘引导图与原图同比例，优先跟随源图实际比例避让碰撞，不套用默认 16:9 压扁。
    const aspect = (input.inpaint && sourceAspect) || parseAspectRatio(ratio) || sourceAspect || parseAspectRatio(defaultImageRatio);
    const resolvedRatio = ratio || (input.inpaint && sourceAspect > 0 ? nearestRatio(sourceAspect) : "");
    const outputWidth = calcDefaultMediaWidth(aspect);
    const outputHeight = (outputWidth - mediaChrome) / aspect + mediaChrome + titleBarHeight;
    const x = node.computedPosition.x + (node.dimensions.width || 320) + 80;
    let y = node.computedPosition.y;
    for (const other of [...getNodes.value].sort((left, right) => left.computedPosition.y - right.computedPosition.y)) {
      const position = other.computedPosition;
      if (position.x < x + outputWidth && position.x + (other.dimensions.width || 320) > x && position.y < y + outputHeight && position.y + (other.dimensions.height || 300) > y) {
        y = position.y + (other.dimensions.height || 300) + 40;
      }
    }
    await batchHistory(async () => {
      signal?.throwIfAborted();
      try {
        addNodes({
          id: nodeId,
          type,
          position: { x, y },
          data: {
            label: `${node.data.label || "图片"} · ${label}`,
            model,
            size,
            ...(resolvedRatio ? { ratio: resolvedRatio } : {}),
            prompt,
            promptModel: prompt.split("\n").map(text => [{ type: "Write", text }]),
            ...(input.inpaint ? {
              inpaint: input.inpaint,
              ...(sourceWidth > 0 && sourceHeight > 0 ? {
                mediaSize: { url: input.inpaint.guide, width: sourceWidth, height: sourceHeight },
                ...(resolvedRatio ? { ratioOverride: { url: input.inpaint.guide, ratio: resolvedRatio, followActual: true } } : {}),
              } : {}),
            } : {}),
          },
        });
        addEdges({ id: edgeId, source: id, sourceHandle: "image", target: nodeId, targetHandle: "in" });
      } catch (error) {
        removeNodes(nodeId, true, false);
        throw error;
      }
      await nextTick();
    });
    return { nodeId, edgeId };
  };
}
