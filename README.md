# vetro-nuvio-updater

Companion **Vetro Shard** (`nuvio-updater`) enabling automatic GitHub Release updates and in-app 1-click installation for **[NuvioTVSmart-by-Swiezaczek](https://github.com/swiezaczek/NuvioTVSmart-by-Swiezaczek)** (`build/samsung-vetro`) on rooted Samsung Tizen TVs (Tizen 4–9).

## How it works
1. Polls `https://api.github.com/repos/swiezaczek/NuvioTVSmart-by-Swiezaczek/releases/latest` using `ETag` (`If-None-Match`).
2. Downloads `NuvioTV-Tizen-<tag>.wgt` and verifies its `sha256` digest against the GitHub Release asset metadata.
3. Extracts the `.wgt` archive, validates `config.xml` compatibility, preserves your TV's `config.xml` and Samsung DUID signatures (`author-signature.xml`, `signature1.xml`), and swaps the application files atomically with `tizenglobalapp:root` ownership and `User::Pkg::<pkgId>::RO` SMACK labels plus automatic backup/rollback.
4. Supports both:
   - **Automatic background updates** (applied immediately when Nuvio is closed, without interrupting active playback).
   - **In-app 1-click `Install`** directly inside Nuvio's Update dialog (via local port `8104` with Tizen 9+ self-only LAN `403` protection).

## Build & Test
```sh
node test.cjs
node pack.cjs
```
