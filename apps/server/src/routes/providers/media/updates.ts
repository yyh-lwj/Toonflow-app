import { Router } from "express";
import u from "@/utils";
import { success } from "@/lib/responseFormat";

export default Router().get("/", async (req, res) => {
  const controller = new AbortController();
  const abort = () => controller.abort();
  res.on("close", abort);
  res.set("Cache-Control", "no-store");
  try {
    res.json(success(await u.mediaProvider.checkBuiltinMediaProviderUpdates(controller.signal)));
  } finally {
    res.off("close", abort);
  }
});
