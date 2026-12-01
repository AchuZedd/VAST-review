# VAST 点评 · 周边餐饮 POI 抓取（高德 Web 服务 API）
# 用法： powershell -File .\fetch-poi.ps1 -Key "你的高德Web服务Key"
# 可选： -Radius 800  -Out shops-poi.json  -Address "浙江省杭州市滨江区西兴街道联慧街88号 联慧科创中心"

param(
  [Parameter(Mandatory = $true)][string]$Key,
  [string]$Address = "浙江省杭州市滨江区西兴街道联慧街88号 联慧科创中心",
  [int]$Radius = 800,
  [string]$Out = "shops-poi.json"
)

$ErrorActionPreference = "Stop"
$base = "https://restapi.amap.com/v3"

function Get-Json([string]$url) {
  start-sleep -Milliseconds 320   # 控制频率，避免触发 QPS 限制
  $r = Invoke-RestMethod -Uri $url -TimeoutSec 30
  if ($r.status -ne "1") { throw ("高德返回错误: " + $r.info + " / " + $r.infocode) }
  return $r
}

# 1. 先定位工区坐标（GCJ-02）
Write-Host "① 解析工区坐标：$Address"
$geo = Get-Json "$base/geocode/geo?key=$Key&address=$([uri]::EscapeDataString($Address))"
$loc = $geo.geocodes[0].location
if (-not $loc) { throw "地址解析失败，请换一个更具体的地址" }
Write-Host "   中心点 = $loc（顺便把这个值填进多维表格的『工区中心点』）"

# 2. 拉取餐饮 POI（餐饮服务大类 050000，分页到空）
$shops = @{}
$page = 1
while ($page -le 40) {
  $url = "$base/place/around?key=$Key&location=$loc&radius=$Radius&types=050000&offset=25&page=$page&extensions=all"
  $res = Get-Json $url
  if (-not $res.pois -or $res.pois.Count -eq 0) { break }
  foreach ($p in $res.pois) {
    $name = [string]$p.name
    if ([string]::IsNullOrWhiteSpace($name)) { continue }
    $key2 = ($name -replace "\(.*?\)|（.*?）|\s", "")
    if ($shops.ContainsKey($key2)) { continue }
    $cost = $null
    if ($p.biz_ext -and $p.biz_ext.cost) { $cost = [double]$p.biz_ext.cost }
    $shops[$key2] = [pscustomobject]@{
      name     = $name
      type     = [string]$p.type
      distance = [int]$p.distance
      address  = [string]$p.address
      cost     = $cost
      location = [string]$p.location
      tel      = [string]$p.tel
    }
  }
  Write-Host ("   第 {0} 页，累计 {1} 家" -f $page, $shops.Count)
  $page++
}

# 3. 输出
$list = $shops.Values | Sort-Object distance
$list | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $Out -Encoding utf8
$csv = $Out -replace "\.json$", ".csv"
$list | Export-Csv -LiteralPath $csv -NoTypeInformation -Encoding utf8

Write-Host ""
Write-Host ("完成：{0} 家，已写入 {1} / {2}" -f $list.Count, $Out, $csv)
Write-Host ("距离区间：{0}m ~ {1}m" -f $list[0].distance, $list[-1].distance)
