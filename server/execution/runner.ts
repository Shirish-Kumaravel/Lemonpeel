/** Assignment-provided mock runner; retries and credit handling live outside it. */
export async function runModel(node: { id: string; type: "image" | "video" }) {
  await new Promise(r => setTimeout(r, node.type === "video" ? 4000 : 1500));
  if (Math.random() < Number(process.env.FAIL_RATE ?? 0.2)) throw new Error("provider_error");
  return `https://cdn.fake/${node.id}.${node.type === "video" ? "mp4" : "png"}`;
}
