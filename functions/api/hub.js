import { handleHubRequest } from "../_lib/hub.js";

export async function onRequest(context) {
  return handleHubRequest(context.request, context.env, context);
}
