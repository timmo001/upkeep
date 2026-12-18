/**
 * The built dashboard's files by name, with a path for those in a folder,
 * such as `icons/icon-192.png`. Production takes them from the bundle built
 * into the binary (`bundled.ts`); tests read a built copy from disk, so
 * loading the server never builds the dashboard.
 */
import { Context, Effect, FileSystem, Layer, Path } from "effect";

export class DashboardFiles extends Context.Service<
  DashboardFiles,
  ReadonlyMap<string, Uint8Array | string>
>()("@upkeep/server/host/DashboardFiles") {
  /** From `bundleDashboard`'s record, whose PNG icons are base64. */
  static readonly fromBundle = (files: Readonly<Record<string, string>>) =>
    Layer.succeed(
      DashboardFiles,
      new Map(
        Object.entries(files).map(([name, body]) => [
          name,
          name.endsWith(".png") ? Buffer.from(body, "base64") : body,
        ]),
      ),
    );

  /** From a built dashboard's folder, such as the one `bun run build` writes. */
  static readonly fromDirectory = (directory: string) =>
    Layer.effect(
      DashboardFiles,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const names = yield* fs.readDirectory(directory, { recursive: true });
        const files = new Map<string, Uint8Array | string>();

        for (const name of names) {
          const file = path.join(directory, name);
          const info = yield* fs.stat(file);

          if (info.type !== "File") continue;

          files.set(
            name,
            name.endsWith(".png")
              ? yield* fs.readFile(file)
              : yield* fs.readFileString(file),
          );
        }

        return files;
      }),
    );
}
