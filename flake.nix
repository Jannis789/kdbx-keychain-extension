{
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
  outputs =
    { self, nixpkgs }:
    let
      pkgs = nixpkgs.legacyPackages.x86_64-linux;
    in
    {
      # Dev-Shell: Node + npm für Build/Test der Extension-Packages, zip für
      # scripts/dev-install.sh (XPI für die Dev-Browser-Policy).
      # (x86_64-linux = Zielrechner; weitere Systeme bei Bedarf ergänzen.)
      #
      # Bewusst mkShell statt bare Deration: `nix develop` auf einer normalen
      # Deration stellt nur deren *Build*-Inputs bereit (stdenv …), nicht node.
      devShells.x86_64-linux.default = pkgs.mkShell {
        packages = [
          pkgs.nodejs
          pkgs.zip
        ];
      };
    };
}
