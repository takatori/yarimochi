{
  description = "yarimochi 開発環境";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-25.11-darwin";
    rust-overlay = {
      url = "github:oxalica/rust-overlay";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs = { self, nixpkgs, rust-overlay }:
    let
      systems = [ "aarch64-darwin" "x86_64-linux" "aarch64-linux" ];
    in
    {
      devShells = nixpkgs.lib.genAttrs systems (system:
        let
          pkgs = import nixpkgs {
            inherit system;
            overlays = [ rust-overlay.overlays.default ];
          };
          # Version and components come from rust-toolchain.toml.
          rust = pkgs.rust-bin.fromRustupToolchainFile ./rust-toolchain.toml;
          # ONNX Runtime for query embeddings, Microsoft's release build. nixpkgs
          # 25.11 has 1.22.2, which crashed the ort crate (2.0.0-rc.15) when it
          # created a session; 1.32.0 works.
          ortRelease = {
            aarch64-darwin = { name = "osx-arm64"; hash = "sha256-a/tciDOEdx+o3bPd8dcS6oqfZ54yIJ2HKSPmfM8s0tU="; };
            x86_64-linux = { name = "linux-x64"; hash = "sha256-yRwTOOO3yqCz75IVczDQPUB7oHFhCeboAbQrDhFMrRY="; };
            aarch64-linux = { name = "linux-aarch64"; hash = "sha256-m0TrrtV0nqgcC9LMk82Osn+vpkGrVqsF+7Fo2MlUH0Q="; };
          }.${system};
          onnxruntime = pkgs.fetchzip {
            url = "https://github.com/microsoft/onnxruntime/releases/download/v1.32.0/onnxruntime-${ortRelease.name}-1.32.0.tgz";
            inherit (ortRelease) hash;
          };
        in
        {
          default = pkgs.mkShell {
            packages = [
              rust
              # The lance crates (phase 0 in docs/handover.md) compile .proto files.
              pkgs.protobuf
              pkgs.just
              # Supply-chain checks (deny.toml): advisories, licenses, sources.
              pkgs.cargo-deny
            ];
            PROTOC = "${pkgs.protobuf}/bin/protoc";
            # Query embeddings run the model through ONNX Runtime, loaded at run time
            # (the ort crate's load-dynamic).
            ORT_DYLIB_PATH = "${onnxruntime}/lib/libonnxruntime${pkgs.stdenv.hostPlatform.extensions.sharedLibrary}";
          };
        });
    };
}
