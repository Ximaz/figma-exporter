# figma-exporter

Export a whole Figma file to local disk from its URL, without an API token or a browser.

## Usage

```sh
figma-export '<figma-url>' [-o ./export]
```

Binaries for Linux and macOS (x64 and arm64) are built by CI and attached to each run as an artifact.

## From source

```sh
bun install
bun run src/cli.ts '<figma-url>'
bun run build   # standalone binary
bun test
```

## License

[MIT](LICENSE)
