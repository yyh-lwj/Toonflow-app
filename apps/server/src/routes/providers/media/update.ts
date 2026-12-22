import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

const inputSchema = z.strictObject({ id: z.enum(["chengfengdu", "yunhuiApi"]) });

export default Router().post("/", validateFields(inputSchema.shape), async (req, res) => {
  const controller = new AbortController();
  const abort = () => controller.abort();
  res.on("close", abort);
  try {
    const { id } = inputSchema.parse(req.body);
    res.set("Cache-Control", "no-store").json(success(await u.mediaProvider.installBuiltinMediaProviderUpdate(id, controller.signal)));
  } finally {
    res.off("close", abort);
  }
});
