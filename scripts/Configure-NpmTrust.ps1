<#
.SYNOPSIS
Preview or configure npm Trusted Publishing for GitHub plugin repositories.
.EXAMPLE
./Configure-NpmTrust.ps1 -Apply
.EXAMPLE
./Configure-NpmTrust.ps1 -RepositoryPath ../new-plugin -Apply
.NOTES
Create the workflow on GitHub before applying. npm requires a successful first
publish within two days. Complete npm's browser verification when prompted.
#>
[CmdletBinding()]
param(
    [string[]] $RepositoryPath = @(
        "$PSScriptRoot/../../dsh-open-in-zed",
        "$PSScriptRoot/..",
        "$PSScriptRoot/../../dsh-plugin-organizer",
        "$PSScriptRoot/../../dsh-in-browser"
    ),
    [switch] $Apply
)

$ErrorActionPreference = 'Stop'
$workflow = 'npm-publish.yml'
$registry = 'https://registry.npmjs.org/'

$bindings = foreach ($path in $RepositoryPath) {
    $package = Get-Content -LiteralPath (Join-Path $path 'package.json') -Raw | ConvertFrom-Json
    $repositoryUrl = $package.repository.url
    if (!$package.name -or $repositoryUrl -notmatch '^(?:git\+)?https://github\.com/([\w.-]+/[\w.-]+?)(?:\.git)?/?$') {
        throw "Expected a package name and GitHub repository.url in $path/package.json"
    }
    $repository = $Matches[1]
    if (!(Test-Path -LiteralPath (Join-Path $path ".github/workflows/$workflow") -PathType Leaf)) {
        throw "Missing .github/workflows/$workflow in $path"
    }
    [pscustomobject]@{ Package = $package.name; Repository = $repository }
}

$failed = [System.Collections.Generic.List[string]]::new()
foreach ($binding in $bindings) {
    Write-Host "$($binding.Package) -> $($binding.Repository)/.github/workflows/$workflow"
    if ($Apply) {
        & npm trust github $binding.Package --repository $binding.Repository --file $workflow --allow-publish --yes --registry $registry
        if ($LASTEXITCODE -ne 0) {
            $failed.Add($binding.Package)
        }
        Start-Sleep -Seconds 2
    }
}

if ($failed) {
    throw "npm did not confirm authorization for: $($failed -join ', '). Check existing bindings with npm trust list."
}
