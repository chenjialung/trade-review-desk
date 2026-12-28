/**
 * 已从「币安交易所图标包」(binance-icons) 下载到 public/crypto-icons 的基础资产清单。
 * 由 scripts/download-binance-icons.ps1 按币安 USDⓈ-M 在交易永续的 baseAsset 与图标包交集生成。
 * 虚拟币品种优先用这里的本地图标（离线可用、与币安 App 里看到的一致），没有的回退到 TV。
 */
export const BINANCE_LOCAL_ICONS: ReadonlySet<string> = new Set(
  ('1inch,aave,ach,ada,agld,algo,alice,alpine,ankr,ape,api3,apt,ar,ark,arpa,asr,astr,atom,auction,ava,avax,axs,' +
  'band,bat,bch,bel,bico,bnb,bnt,btc,c98,cake,celo,celr,cfx,chr,chz,ckb,comp,coti,crv,ctk,ctr,ctsi,cvc,cvx,' +
  'dash,dexe,dia,doge,dot,dusk,dydx,egld,enj,ens,etc,eth,ethw,fet,fida,fil,flow,flux,gala,gas,glm,gmt,grt,gtc,' +
  'hbar,hive,hot,icp,ilv,imx,inj,iost,iota,iotx,jasmy,joe,jst,kava,knc,ksm,ldo,link,lit,lpt,lsk,ltc,magic,mana,' +
  'mask,mina,mtl,near,neo,nmr,og,ogn,one,ong,ont,op,paxg,people,pha,polyx,powr,prom,pundix,qnt,qtum,rare,rif,' +
  'rlc,rose,rsr,rune,rvn,sand,santos,sfp,skl,sky,slp,snx,sol,spell,ssv,steem,stx,sun,super,sushi,t,theta,tlm,' +
  'trb,trx,twt,uma,uni,usdc,ustc,vet,vtho,waxp,woo,xlm,xmr,xrp,xtz,xvg,xvs,yfi,ygg,zec,zen,zil,zrx').split(','),
);
