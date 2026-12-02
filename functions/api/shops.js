import { handleShopsRequest } from "../_lib/shops.js";

export async function onRequest(context) {
  return handleShopsRequest(context.request, context.env || {}, context);
}
