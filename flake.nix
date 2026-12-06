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
          };
        });
    };
}
