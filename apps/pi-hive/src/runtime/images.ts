import type { Tool } from "@earendil-works/pi-ai";
import { string } from "./values.ts";

// Parse only the original user's input, never a model-written task or quoted history.
export function imageRequest(input: string) {
  const task = input.replace(/^\[image-gen\](?:\s+|$)/, "");
  return { task, imageGen: task !== input };
}

export function imageDeclaration(parameters: Tool["parameters"]) {
  const properties = { ...(parameters as { properties?: Record<string, unknown> }).properties };
  delete properties.num_last_images_to_include;
  return {
    description:
      "Generate an image or edit workspace images by path. Returns the saved artifact path. Do not regenerate a completed artifact.",
    parameters: { ...parameters, properties },
  };
}

export function imageInputs(args: Record<string, unknown>, local: (path: string) => string, canRead: boolean) {
  // image_gen runs in the parent. Its recent images belong to that conversation, not this worker.
  if (args.num_last_images_to_include != null) throw new Error("Workers cannot use parent conversation images.");
  const paths = args.referenced_image_paths;
  if (paths == null) return;
  if (!Array.isArray(paths) || (paths.length && !canRead))
    throw new Error("Image references require workspace read access.");
  args.referenced_image_paths = paths.map((path) => local(string(path, "image path")));
}
