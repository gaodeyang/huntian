{
  description = "Huntian packages";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  };

  outputs =
    { self, nixpkgs }:
    let
      supportedSystems = [
        "x86_64-linux"
        "aarch64-linux"
      ];

      forAllSystems = nixpkgs.lib.genAttrs supportedSystems;
    in
    {
      packages = forAllSystems (
        system:
        let
          pkgs = import nixpkgs { inherit system; };
        in
        rec {
          huntian = pkgs.callPackage ./nix/package.nix { };
          default = huntian;
        }
      );

      apps = forAllSystems (system: {
        huntian = {
          type = "app";
          program = "${nixpkgs.lib.getExe self.packages.${system}.huntian}";
        };
        default = self.apps.${system}.huntian;
      });
    };
}
