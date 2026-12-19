/**
 * WBSK 白盒表 + 常量密钥（自动生成，勿手改）
 *
 * 由安卓 `byd/WbskTablesData.kt` 逐字搬来：8 张字节表(256B) + 8 张 u32 表(1KB)
 * + 加密/解密各 2 把白盒密钥 + 4 张 nibble 置换表。
 * 生成器：.verify/gen_wbsk_tables.js（避免手抄 14KB base64 出错）
 */
export class WbskTablesData {
  static readonly ENC_INIT_XOR: string =
    '6X8zKLT6xBiVhNVKYqQGXJJlSrYkqx3C4wJYPnH3jNgl+gfvnn3QUbVKwYquaDoRvaGCke9pW9wsOx4E/nRCyQMeIDhEWmp3' +
    'j5qts8DX6/GOxrxCNtV9Zgvs9SYbW5moPl/tAIocqPtEsGWc08AueUvTnoQOwfSsMiN66FgavG7GjqjXX0Hqnh96IvYPNWaz' +
    'Hgb6VdI9mOrBarykhEJ0INBMbsAfiSO4Xf/pfDgJr5FZMnkezAy5JtionGhDivbobZ7Xo/i4AIVyFjVW6y3GSXDtWfqhIYkM' +
    'aMxP3ZW6Hzets8JjcZI9QP5SBhIt7tuM8ysddmHmQzqh3IDKu5teDw==';
  static readonly ENC_ROUND_XOR: string =
    'AR8vNUNeaXCIlKK3ydPi/xAE/VXTNJ7mxWm3r4tIcS8s/wHvlH7XWLpFyoOmZjYQN1XoAYwQov9PuGWe2s8te0vZkIEIyfGr' +
    'PSd77FMRtGRYMnweyAq6IdGrnm1Ej/zjYZDZpvW+AoB6Ezxc5CDFTXrmWvWpLY4Ba8NM35u9FDWCxbxKONN0YAzm8iMXXJuv' +
    'mm1MuyKmH8HoBl89ffuM3qS9z2t6lzFB9lYGHCLp2Iuyr4We4GpU0yU3Hgj5dE7DzoOh2V1P6psYdSj8CT5suNZMbsoXiiGw' +
    'U/Dnez0MrJLjczYqtP7AEJ+J1EZuqgFc/CkScWPgTz+i0o7EuZ9XAQ==';
  static readonly ENC_SBOX: string =
    'dJsD/Pv3WHX/f3uLUd9AyhOOMV4z1XLhLu/SEsGqKyZwCxHj3NuIIGW+iTbRoWfuyfjW6P3AWW/CmKKVLJadUAa4OM/E+j4K' +
    'hOAnGBuPDynsuyKTDTe1aOKNFwWwpmN+AoVL5DnmO6mM13G0ghSokNAlUhVbnmREmQht9aBMauq/Q5pdhzpHXyQaRVPz3kbM' +
    'EBbUSAnyYoZJnAd4IyrIrKSuy9MdxYCzALFcQmlseasfkafOfQ7tYU9W2hl6+XySuevd/oHpPLaK9pc1a70ex/A9SkF3IW5X' +
    'uq8EsufDcwHNMp8MHPSlZjTxL012rcY/o1S3lOXYKE5g2S2DMFW8Wg==';
  static readonly ENC_FINAL_XOR: string =
    'CtlhLTf9g5kaXqZ5zuhNt9MCuPLiJFtAwYFwrBgylm1qtwBDUZ3p+XM6yh2lhijaJ/BACB3Rqbg5c4BY7cFilTjsWhoJy7un' +
    'KmiRSv/QfYj1JpTRygF/a+yiU4A0HbpDhlntrLN6BhyT2Cb2TmDPM5hE+L+ibBkDj8I46ltz2iwZxnE6Lu6TjgFKvWTR81+q' +
    'W4A+f2Kr0cREDv0rn78Q46B/x4abWiM/tvoL1WRH5B58oR1VTYby4GQh2Qe4kjjOyxmm7f86TlfTlmW9CSCAceI4h8fYGGF+' +
    '879PliUCo1tNnitqf7vF0VcT6DePqQn2vmHYlIZBPCyv4hzBelbwCQ==';
  static readonly DEC_INIT_XOR: string =
    'ChAkOkhSYHGKmqK/ytfi91SSeKFtAU8i0BI+yLOB+e0lzQJINXOgU/u3Y5of49+Lf7tYbqouPgfnyEEXmfSD0c8sFdDktP2Y' +
    'p3aIUQM4QWKwfp2B/M7vEzIi3ApYq29BGAfE4t+eiLJjXfdzKUM6p5RfvP6MHtnKTw7nKXlprzCEav66m98Q7A9CwDqvXHIr' +
    '2k3gwxeHnvhYbb6gOwokfPCkg5ay487VJzMQRWJ+VQ7nOdAUyP+/inyjnmdKKQNfpPhoUHIyIkjO7wLehr2bFDDuSQYvoHJp' +
    'svVVg93NE5Zjh6J5V0UMOBXQJOH8kbnIQNw/JQpgX6aUjHnz4RvMuw==';
  static readonly DEC_ROUND_XOR: string =
    'Nu9IBiiqfmi9+lSD1MkZlOA80hjA8LiMdaKaaUgsAlhN0DYvBWVYp5eKcvjjG8C/Ch4pNENSb3CHnaG7yNTp/yPADkowdqNT' +
    '+L5mlBrv04+l/2VfcjwrQMLgA9yEtpoadrFXbKElMw7rw0sRkfGH0GeHqXpZRAQ+HdIk5POcvsmxfZ+B9s/mFjcq1wxfrGZN' +
    '+qCFkbbpzd4hNhFGZH5aAFiccqBqCUos2hw+yrKH/eCIb/e2mN0Q7A9EwTCgXnMg1EXgzxWOmvRcarKuMw4hds4uHt3hufSf' +
    'onmEVQYyQWEZA8/j3pqCvm1Q9HQqSTmjl1C49oMf0sVCCeQhemKnPA==';
  static readonly DEC_INV_SBOX: string =
    'PbWHE2tCOzUy4m7WUr9xTjFp8oPR6ZWSrvy5y3wCDpbY2wGw+w/MhRiJftcAOro2VCUnzXIcS5/so1M5WI7lEP56BV6QqyNv' +
    'Fi2im4C7Yvh9R9w0CIiBqdrH1N8Z6+0bW0PCsntV0MlgvUQRMOSz9tNhKiaepwQvCRdoyB1fY84+dTiTIDN0PBX6RhR258Ss' +
    'TAyPmP3dtvRcKfDm4QpQEriMnQ0aisFmlOpIJIQoxnhAH2cGWk1qqiJPl/XSWaX5HkFKhs/D4MB5vCED8aSokVEur8r/Xa03' +
    '1aboB22anGVJtLegggvuP2xwsSvZvo1/c8WL42ShRVYs9+/z3ld3mQ==';
  static readonly DEC_FINAL_XOR: string =
    'AW8l3Psf4TyMesFaQ5e3oGoJQLidcYFa5h2rNiXz0cwqQgb/1TPHGKBX5ntrt5yD3L39AiTLO+hapByAmkRrfv6f2S0N5h3G' +
    'eoczoLFmRFEccTLB4wH3K55n201ah6m57I7GOBf4D9VokS62qH1VQD9QGObMJdoOsUr3bXSqjJCI4aVWc5BtsAP8TdjFHTkq' +
    'ch1fr4xrm0D0D7smO+zB38an7BI51CX8TrQMlYpbcGJbMXeKqUeyZNspmAgVyOzwTCJsl7Zcp33HNYkQDND/5pH/tUNuinKl' +
    'HuJXy9YCITW41pptRahQiT/OdOf5LwASpsiLf124QJQk2WH56DsSDg==';
  static readonly ENC_TE0: string =
    'mnR0xxebm20EAwMI5vz8Xu37+1cp9/ccDVhYVbN1ddEi//8Rkn9/wb17e9f9i4unMlFRH3jf37qgQEBwpsrKI04TE9L+jo6g' +
    'iDExTDReXhtEMzOI+dXVmrtyctji4eEPtC4uiyjv7zrw0tKSgBISwmLBwe9VqqqZtysrjZ8mJkSQcHDAPQsLN4IREc8u4+My' +
    '9dzclPfb2513iIhmmyAgS9NlZSHUvr578YmJpkw2No7y0dGfGKGhvMlnZ+zk7u4LasnJ5Sf4+BZ/1ta0LejoNe/9/VmrwMAr' +
    'OllZFcJvb+FgwsLiXZiYpRuiorgZlZVqtSwshF+WlqQcnZ1jC1BQWwwGBg7NuLj1Rzg4hqjPzyqhxMQtJfr6GY4+PkAFCgoJ' +
    'eoSEZyvg4DuTJydPTRgY1YcbG81yj49hAg8PAbopKYXl7OwE17u7fbAiIoJek5OiPw0NOUk3N4zZtbV6x2ho5uDi4gL/jY2p' +
    'QxcX3zMFBTHLsLD7XKamnsRjY+i+fn7QOwICOPOFhaFtS0v3IeTkPYE5OUYv5uY0jTs7RxGpqbb2jIyuc9fXv7hxcdzBtLT9' +
    '+4KCqEEUFN1XqKiWW5CQq3vQ0Lu5JSWKMFJSEokVFco3W1sdFJ6ea8pkZOeqRER3GpmZZQcICAbfbW0p4/X1UVCgoJBmTEz+' +
    'xWpq6Sbq6jPIv7/6pENDeFaamqM8XV0TeYeHbEU6OompR0d8CF9fWpEkJE1GGhrTY0VF8Q5TU1Ik8/MY9N7em6xGRn5lzMzk' +
    'SxAQ208WFtRx1NS9p0hIdjEJCTbr8vJY22JiKHyGhm5hSUn2FZycZAkHBwyXeHjGniMjQpYqKkOtyMglFqysvlqkpJcerq6w' +
    'Z8vL7X7T07KMHR3DacXF6nCAgGDOs7PyAAAAANKxsX81XFwUa0JC+NFpaSbWbGwusXl51h2rq7dIHx/aEpGRb1mnp5xkzs7r' +
    'v3192T4ODjDs7e0D2GFhLKJPT3EPVlZUdtras4oZGcWVenrJ4fn5VrZ8fN4QkpJi2rm5defr6w383d2T7v7+UPiBgazq6ekF' +
    'hjw8Ts+2tvR1ioppLPb2HlOXl6+DNTVB3WtrJ9y9vXOEHh7Lo8fHLyDw8BCPPT1JpUpKeWhBQfyZd3fMsiEhj95ubiADV1df' +
    'xrq681Kvr5EKBAQH0LKyciPn5z+uw8MilHNzyDgBATxszc3jizIySFifn6o2DAw+hRwcxCr09BcTpaWxzGZm7ko0NIfo8fFc' +
    'mC8vSm9NTfmcdnbOH62tua/GxiRCPz+BVKOjmAFUVF3Dt7f/UZSUrenl5Qp92Ni1nSgoRW5OTvDAYGDg+tnZlbwtLYN0g4No' +
    'QDAwgDlVVRrVvLx0BlpaUw==';
  static readonly ENC_TE1: string =
    'dHTHmpubbRcDAwgE/Pxe5vv7V+339xwpWFhVDXV10bP//xEif3/Bknt7172Li6f9UVEfMt/funhAQHCgysojphMT0k6OjqD+' +
    'MTFMiF5eGzQzM4hE1dWa+XJy2Lvh4Q/iLi6LtO/vOijS0pLwEhLCgMHB72KqqplVKyuNtyYmRJ9wcMCQCws3PRERz4Lj4zIu' +
    '3NyU9dvbnfeIiGZ3ICBLm2VlIdO+vnvUiYmm8TY2jkzR0Z/yoaG8GGdn7Mnu7gvkycnlavj4FifW1rR/6Og1Lf39We/AwCur' +
    'WVkVOm9v4cLCwuJgmJilXaKiuBuVlWoZLCyEtZaWpF+dnWMcUFBbCwYGDgy4uPXNODiGR8/PKqjExC2h+voZJT4+QI4KCgkF' +
    'hIRneuDgOysnJ0+TGBjVTRsbzYePj2FyDw8BAikphbrs7ATlu7t91yIigrCTk6JeDQ05Pzc3jEm1tXrZaGjmx+LiAuCNjan/' +
    'FxffQwUFMTOwsPvLpqaeXGNj6MR+ftC+AgI4O4WFofNLS/dt5OQ9ITk5RoHm5jQvOztHjampthGMjK7219e/c3Fx3Li0tP3B' +
    'goKo+xQU3UGoqJZXkJCrW9DQu3slJYq5UlISMBUVyolbWx03np5rFGRk58pERHeqmZllGggIBgdtbSnf9fVR46CgkFBMTP5m' +
    'amrpxerqMya/v/rIQ0N4pJqao1ZdXRM8h4dseTo6iUVHR3ypX19aCCQkTZEaGtNGRUXxY1NTUg7z8xgk3t6b9EZGfqzMzORl' +
    'EBDbSxYW1E/U1L1xSEh2pwkJNjHy8ljrYmIo24aGbnxJSfZhnJxkFQcHDAl4eMaXIyNCnioqQ5bIyCWtrKy+FqSkl1qurrAe' +
    'y8vtZ9PTsn4dHcOMxcXqaYCAYHCzs/LOAAAAALGxf9JcXBQ1QkL4a2lpJtFsbC7WeXnWsaurtx0fH9pIkZFvEqennFnOzutk' +
    'fX3Zvw4OMD7t7QPsYWEs2E9PcaJWVlQP2tqzdhkZxYp6esmV+flW4Xx83raSkmIQubl12uvrDefd3ZP8/v5Q7oGBrPjp6QXq' +
    'PDxOhra29M+Kiml19vYeLJeXr1M1NUGDa2sn3b29c9weHsuEx8cvo/DwECA9PUmPSkp5pUFB/Gh3d8yZISGPsm5uIN5XV18D' +
    'urrzxq+vkVIEBAcKsrJy0OfnPyPDwyKuc3PIlAEBPDjNzeNsMjJIi5+fqlgMDD42HBzEhfT0FyqlpbETZmbuzDQ0h0rx8Vzo' +
    'Ly9KmE1N+W92ds6cra25H8bGJK8/P4FCo6OYVFRUXQG3t//DlJStUeXlCunY2LV9KChFnU5O8G5gYODA2dmV+i0tg7yDg2h0' +
    'MDCAQFVVGjm8vHTVWlpTBg==';
  static readonly ENC_TE2: string =
    'dMeadJttF5sDCAQD/F7m/PtX7fv3HCn3WFUNWHXRs3X/ESL/f8GSf3vXvXuLp/2LUR8yUd+6eN9AcKBAyiOmyhPSThOOoP6O' +
    'MUyIMV4bNF4ziEQz1Zr51XLYu3LhD+LhLou0Lu86KO/SkvDSEsKAEsHvYsGqmVWqK423KyZEnyZwwJBwCzc9CxHPghHjMi7j' +
    '3JT13Nud99uIZneIIEubIGUh02W+e9S+iabxiTaOTDbRn/LRobwYoWfsyWfuC+TuyeVqyfgWJ/jWtH/W6DUt6P1Z7/3AK6vA' +
    'WRU6WW/hwm/C4mDCmKVdmKK4G6KVahmVLIS1LJakX5adYxydUFsLUAYODAa49c24OIZHOM8qqM/ELaHE+hkl+j5Ajj4KCQUK' +
    'hGd6hOA7K+AnT5MnGNVNGBvNhxuPYXKPDwECDymFuinsBOXsu33XuyKCsCKTol6TDTk/DTeMSTe1etm1aObHaOIC4OKNqf+N' +
    'F99DFwUxMwWw+8uwpp5cpmPoxGN+0L5+Ajg7AoWh84VL921L5D0h5DlGgTnmNC/mO0eNO6m2EamMrvaM179z13HcuHG0/cG0' +
    'gqj7ghTdQRSolleokKtbkNC7e9AlirklUhIwUhXKiRVbHTdbnmsUnmTnymREd6pEmWUamQgGBwhtKd9t9VHj9aCQUKBM/mZM' +
    'aunFauozJuq/+si/Q3ikQ5qjVppdEzxdh2x5hzqJRTpHfKlHX1oIXyRNkSQa00YaRfFjRVNSDlPzGCTz3pv03kZ+rEbM5GXM' +
    'ENtLEBbUTxbUvXHUSHanSAk2MQnyWOvyYijbYoZufIZJ9mFJnGQVnAcMCQd4xpd4I0KeIypDlirIJa3IrL4WrKSXWqSusB6u' +
    'y+1ny9OyftMdw4wdxeppxYBgcICz8s6zAAAAALF/0rFcFDVcQvhrQmkm0WlsLtZsedaxeau3Hasf2kgfkW8SkaecWafO62TO' +
    'fdm/fQ4wPg7tA+ztYSzYYU9xok9WVA9W2rN22hnFihl6yZV6+Vbh+XzetnySYhCSuXXauesN5+vdk/zd/lDu/oGs+IHpBerp' +
    'PE6GPLb0z7aKaXWK9h4s9pevU5c1QYM1ayfda71z3L0ey4Qexy+jx/AQIPA9SY89SnmlSkH8aEF3zJl3IY+yIW4g3m5XXwNX' +
    'uvPGuq+RUq8EBwoEsnLQsuc/I+fDIq7Dc8iUcwE8OAHN42zNMkiLMp+qWJ8MPjYMHMSFHPQXKvSlsROlZu7MZjSHSjTxXOjx' +
    'L0qYL035b012zpx2rbkfrcYkr8Y/gUI/o5hUo1RdAVS3/8O3lK1RlOUK6eXYtX3YKEWdKE7wbk5g4MBg2ZX62S2DvC2DaHSD' +
    'MIBAMFUaOVW8dNW8WlMGWg==';
  static readonly ENC_TE3: string =
    'x5p0dG0Xm5sIBAMDXub8/Fft+/scKff3VQ1YWNGzdXURIv//wZJ/f9e9e3un/YuLHzJRUbp4399woEBAI6bKytJOExOg/o6O' +
    'TIgxMRs0Xl6IRDMzmvnV1di7cnIP4uHhi7QuLjoo7++S8NLSwoASEu9iwcGZVaqqjbcrK0SfJibAkHBwNz0LC8+CEREyLuPj' +
    'lPXc3J3329tmd4iIS5sgICHTZWV71L6+pvGJiY5MNjaf8tHRvBihoezJZ2cL5O7u5WrJyRYn+Pi0f9bWNS3o6Fnv/f0rq8DA' +
    'FTpZWeHCb2/iYMLCpV2YmLgboqJqGZWVhLUsLKRflpZjHJ2dWwtQUA4MBgb1zbi4hkc4OCqoz88tocTEGSX6+kCOPj4JBQoK' +
    'Z3qEhDsr4OBPkycn1U0YGM2HGxthco+PAQIPD4W6KSkE5ezsfde7u4KwIiKiXpOTOT8NDYxJNzd62bW15sdoaALg4uKp/42N' +
    '30MXFzEzBQX7y7CwnlympujEY2PQvn5+ODsCAqHzhYX3bUtLPSHk5EaBOTk0L+bmR407O7YRqamu9oyMv3PX19y4cXH9wbS0' +
    'qPuCgt1BFBSWV6ioq1uQkLt70NCKuSUlEjBSUsqJFRUdN1tbaxSenufKZGR3qkREZRqZmQYHCAgp321tUeP19ZBQoKD+ZkxM' +
    '6cVqajMm6ur6yL+/eKRDQ6NWmpoTPF1dbHmHh4lFOjp8qUdHWghfX02RJCTTRhoa8WNFRVIOU1MYJPPzm/Te3n6sRkbkZczM' +
    '20sQENRPFha9cdTUdqdISDYxCQlY6/LyKNtiYm58hob2YUlJZBWcnAwJBwfGl3h4Qp4jI0OWKiolrcjIvhasrJdapKSwHq6u' +
    '7WfLy7J+09PDjB0d6mnFxWBwgIDyzrOzAAAAAH/SsbEUNVxc+GtCQibRaWku1mxs1rF5ebcdq6vaSB8fbxKRkZxZp6frZM7O' +
    '2b99fTA+Dg4D7O3tLNhhYXGiT09UD1ZWs3ba2sWKGRnJlXp6VuH5+d62fHxiEJKSddq5uQ3n6+uT/N3dUO7+/qz4gYEF6unp' +
    'ToY8PPTPtrZpdYqKHiz29q9Tl5dBgzU1J91ra3Pcvb3LhB4eL6PHxxAg8PBJjz09eaVKSvxoQUHMmXd3j7IhISDebm5fA1dX' +
    '88a6upFSr68HCgQEctCysj8j5+cirsPDyJRzczw4AQHjbM3NSIsyMqpYn58+NgwMxIUcHBcq9PSxE6Wl7sxmZodKNDRc6PHx' +
    'SpgvL/lvTU3OnHZ2uR+trSSvxsaBQj8/mFSjo10BVFT/w7e3rVGUlArp5eW1fdjYRZ0oKPBuTk7gwGBglfrZ2YO8LS1odIOD' +
    'gEAwMBo5VVV01by8UwZaWg==';
  static readonly DEC_TD0: string =
    'uL69tuFgRy1k6b+6e4A+Nj5+lf2fm5e3NzE5P7Gwt72JpwDO/N7jY6JsY0My8MCV7dMWix2Y/3ql891WeeR40QLLjKjNHRed' +
    'taAYgUEYoQg6/s+REjqY+s6xgHXfqzcndLLWa8FcRjv1fBufoXPypbdEjqbKoe5mBQpALlXIs/mrnDEiA3hdHK3AdBNLJeJu' +
    'CzvkWcKj5W2LSmcHk2vIikepVtQfdTY0DWWxuF9qhHk23P121lraVJb6ehQKxoaklTX1pxBn3mxC5Y18w+Aqy8wuU9OYz9Be' +
    'JhD8otymPSznxC7mKIEI4WeH51fFjKsPK6yRsmXqsL6bCGZEQ6pc2FoPJ8ezTIWt07toSky5K8AI2aVHIYMC5W4WWxCFK/p0' +
    'bFeIqhZo1WeS2DsgpjAM4nYsDcZ3EZn/hCbxeKPdkLXe58yIfexy1cZNuPHEhKQDMNT3fXAkB80tQNRT7DRQFcBCsvU1bXzS' +
    '1RUF57khrEL9PacNQIYfmp4HbEh+jjU9Y4jtXCAe9qvSKJuwGZfwflB2rwoYBnPZrpQ6K7wU4FVTmuxo6G5NJuJ96ltvWIKu' +
    'W9VS3ho5kv5zE5PzP8NhAgd3VxcP+CLu+PS88n9DwZI5BNhhdb3cYoyPnPjknqJFj4WW9Cq0yY9XmeZkBpUTieABtLPp0RyC' +
    'O3Ce9jRidtuvDc6G2+jGhF7fWNqgPgbrJyI/ITMzMzOKGTI+0FnRWOYDu7/IVEwyRUhDOfkyrQak8dddab9KJL8c71EbyseX' +
    'E/VrAL5SI+Pyk1XdAdquTIa4ddeB69lgakYm5N2K+aD2zUgxmXkD6afSn7EkUXcdJVN9FrtdKe8upJq7FNYByE4v6Gru8oOj' +
    'y7OPcde2Yk6Rxd9a6/2Jr1n2RTcM9yjqso1aG+PMJe1hKh6MnXoJ4Bx/PDgjLTAlXftOPDiSC89oKRWHFdsKxKpkaU+pznsf' +
    '8MJCNftjL8HRRX8aHsnNnOWQqEGclp28PQzSZYC3fty9I6ZLlD/+rPcOgXLZifOpIrzDg0RHSTAX/2QJKU7bX9onlLmocfih' +
    'ca30cwCfGYCCGjg6kPlxGHxByptROBGYPMFqC+88XxFmpaNJVMe58HpebwFK74d3mtc0KY5JbQy0rhKFEQt50PMAinusAsWN' +
    'iObTaU1bvvx4ovt/BAlPKrDhRCOHX8SZg1XLkLbjSy/qcuFS9HQUkyziZU1gr6lA+pFe1lg3GpRttUEojagPythPcB4xnQTD' +
    'Ykss6GsbVBnUHw7sL+1uRpdmwo7PIFnfVnugDsfuIcJIF6oERosQnskSHZZJVrX3/mEgxXJQYAXx/Lb7UgUtzP/Q6W8ONutQ' +
    'XGmLcE+6JMkJb7q0uoJREg==';
  static readonly DEC_TD1: string =
    'vr22uGBHLeHpv7pkgD42e36V/T6bl7efMTk/N7C3vbGnAM6J3uNj/GxjQ6LwwJUy0xaL7Zj/eh3z3Val5HjRecuMqAIdF53N' +
    'oBiBtRihCEH+z5E6Opj6ErGAdc6rNyffstZrdFxGO8F8G5/1c/KloUSOpreh7mbKCkAuBciz+VWcMSKreF0cA8B0E60l4m5L' +
    'O+RZC6PlbcJKZweLa8iKk6lW1Ed1NjQfZbG4DWqEeV/c/XY2WtpU1vp6FJbGhqQKNfWnlWfebBDljXxC4CrLwy5T08zP0F6Y' +
    'EPyiJqY9LNzELubngQjhKIfnV2eMqw/FrJGyK+qwvmUIZkSbqlzYQw8nx1pMha2zu2hK07krwEzZpUcIgwLlIRZbEG4r+nSF' +
    'V4iqbGjVZxbYOyCSMAzipiwNxnYRmf93JvF4hN2QtaPnzIje7HLVfU248caEpAPE1Pd9MCQHzXBA1FMtNFAV7EKy9cBtfNI1' +
    'FQXn1SGsQrk9pw39hh+aQAdsSJ6ONT1+iO1cYx72qyAom7DSl/B+GXavClAGc9kYlDorrhTgVbya7GhTbk0m6H3qW+JYgq5v' +
    '1VLeWzmS/hoTk/Nzw2ECP3dXFwf4Iu4P9Lzy+EPBkn8E2GE5vdxidY+c+IyeokXkhZb0j7TJjyqZ5mRXlROJBgG0s+DRHILp' +
    'cJ72O2J22zQNzoav6MaE299Y2l4+BuugIj8hJzMzMzMZMj6KWdFY0AO7v+ZUTDLISEM5RTKtBvnx112kv0okaRzvUb/Kx5cb' +
    '9WsAE1Ij476TVd3y2q5MAbh114br2WCBRibkaor5oN3NSDH2eQPpmdKfsadRdx0kU30WJV0p77ukmrsu1gHIFC/oak7yg6Pu' +
    's49xy7ZiTtfF31qR/Ymv6/ZFN1n3KOoMjVobsswl7eMqHoxhegngnX88OBwtMCUj+048XZILzzgpFYdo2wrEFWRpT6rOex+p' +
    'wkI18GMvwftFfxrRyc2cHpCoQeWWnbycDNJlPbd+3IAjpku9P/6slA6BcveJ86nZvMODIkdJMET/ZAkXTttfKSeUudpx+KGo' +
    'rfRzcZ8ZgAAaODqC+XEYkEHKm3w4EZhRwWoLPDxfEe+lo0lmx7nwVF5vAXrvh3dK1zQpmkltDI6uEoW0C3nQEQCKe/MCxY2s' +
    '5tNpiFu+/E2i+394CU8qBOFEI7BfxJmHVcuQg+NLL7Zy4VLqdBST9OJlTSyvqUBgkV7W+jcalFi1QShtqA/KjU9wHtidBMMx' +
    'SyzoYhtUGWsfDuzU7W5GL2bCjpcgWd/Pe6AOVu4hwscXqgRIixCeRhIdlslWtfdJYSDF/lBgBXL8tvvxBS3MUtDpb/8261AO' +
    'aYtwXLokyU9vurQJglESug==';
  static readonly DEC_TD2: string =
    'vba4vkct4WC/umTpPjZ7gJX9Pn6Xt5+bOT83Mbe9sbAAzomn42P83mNDomzAlTLwFovt0/96HZjdVqXzeNF55IyoAssXnc0d' +
    'GIG1oKEIQRjPkTr+mPoSOoB1zrE3J9+r1mt0skY7wVwbn/V88qWhc46mt0TuZsqhQC4FCrP5VcgxIqucXRwDeHQTrcDibksl' +
    '5FkLO+VtwqNnB4tKyIqTa1bUR6k2NB91sbgNZYR5X2r9djbc2lTWWnoUlvqGpArG9aeVNd5sEGeNfELlKsvD4FPTzC7QXpjP' +
    '/KImED0s3KYu5ufECOEogedXZ4erD8WMkbIrrLC+ZepmRJsIXNhDqifHWg+FrbNMaErTuyvATLmlRwjZAuUhg1sQbhb6dIUr' +
    'iKpsV9VnFmg7IJLYDOKmMA3GdiyZ/3cR8XiEJpC1o93MiN7nctV97Ljxxk2kA8SE930w1AfNcCTUUy1AUBXsNLL1wEJ80jVt' +
    'BefVFaxCuSGnDf09H5pAhmxIngc1PX6O7VxjiParIB6bsNIo8H4Zl68KUHZz2RgGOiuulOBVvBTsaFOaTSbobupb4n2Crm9Y' +
    'Ut5b1ZL+GjmT83MTYQI/w1cXB3ci7g/4vPL49MGSf0PYYTkE3GJ1vZz4jI+iReSelvSPhcmPKrTmZFeZE4kGlbSz4AEcgunR' +
    'nvY7cHbbNGLOhq8NxoTb6FjaXt8G66A+PyEnIjMzMzMyPooZ0VjQWbu/5gNMMshUQzlFSK0G+TLXXaTxSiRpv+9RvxzHlxvK' +
    'awAT9SPjvlJV3fKTrkwB2nXXhrjZYIHrJuRqRvmg3YpIMfbNA+mZeZ+xp9J3HSRRfRYlUynvu12auy6kAcgU1uhqTi+Do+7y' +
    'j3HLs2JO17bfWpHFia/r/UU3WfYo6gz3WhuyjSXt48wejGEqCeCdejw4HH8wJSMtTjxd+wvPOJIVh2gpCsQV22lPqmR7H6nO' +
    'QjXwwi/B+2N/GtFFzZweyahB5ZCdvJyW0mU9DH7cgLemS70j/qyUP4Fy9w7zqdmJw4MivEkwREdkCRf/218pTpS52if4oahx' +
    '9HNxrRmAAJ84OoIacRiQ+cqbfEERmFE4ags8wV8R7zyjSWalufBUx28Bel6Hd0rvNCma120MjkkShbSuedARC4p78wDFjawC' +
    '02mI5r78TVv7f3iiTyoECUQjsOHEmYdfy5CDVUsvtuPhUupyFJP0dGVNLOKpQGCvXtb6kRqUWDdBKG21D8qNqHAe2E8EwzGd' +
    'LOhiS1QZaxsO7NQfbkYv7cKOl2ZZ388goA5WeyHCx+6qBEgXEJ5Gix2WyRK190lWIMX+YWAFclC2+/H8LcxSBelv/9DrUA42' +
    'i3BcaSTJT7q6tAlvURK6gg==';
  static readonly DEC_TD3: string =
    'tri+vS3hYEe6ZOm/NnuAPv0+fpW3n5uXPzcxOb2xsLfOiacAY/ze40OibGOVMvDAi+3TFnodmP9WpfPd0XnkeKgCy4ydzR0X' +
    'gbWgGAhBGKGROv7P+hI6mHXOsYAn36s3a3Sy1jvBXEaf9XwbpaFz8qa3RI5myqHuLgUKQPlVyLMiq5wxHAN4XROtwHRuSyXi' +
    'WQs75G3Co+UHi0pnipNryNRHqVY0H3U2uA1lsXlfaoR2Ntz9VNZa2hSW+nqkCsaGp5U19WwQZ958QuWNy8PgKtPMLlNemM/Q' +
    'oiYQ/Czcpj3m58Qu4SiBCFdnh+cPxYyrsiuskb5l6rBEmwhm2EOqXMdaDyets0yFStO7aMBMuStHCNml5SGDAhBuFlt0hSv6' +
    'qmxXiGcWaNUgktg74qYwDMZ2LA3/dxGZeIQm8bWj3ZCI3ufM1X3scvHGTbgDxISkfTDU981wJAdTLUDUFew0UPXAQrLSNW18' +
    '59UVBUK5IawN/T2nmkCGH0ieB2w9fo41XGOI7asgHvaw0iibfhmX8ApQdq/ZGAZzK66UOlW8FOBoU5rsJuhuTVvifequb1iC' +
    '3lvVUv4aOZLzcxOTAj/DYRcHd1fuD/gi8vj0vJJ/Q8FhOQTYYnW93PiMj5xF5J6i9I+Flo8qtMlkV5nmiQaVE7PgAbSC6dEc' +
    '9jtwnts0YnaGrw3OhNvoxtpe31jroD4GISciPzMzMzM+ihkyWNBZ0b/mA7syyFRMOUVIQwb5Mq1dpPHXJGm/SlG/HO+XG8rH' +
    'ABP1a+O+UiPd8pNVTAHarteGuHVggevZ5GpGJqDdivkx9s1I6Zl5A7Gn0p8dJFF3FiVTfe+7XSm7LqSayBTWAWpOL+ij7vKD' +
    'ccuzj07XtmJakcXfr+v9iTdZ9kXqDPcoG7KNWu3jzCWMYSoe4J16CTgcfzwlIy0wPF37Ts84kguHaCkVxBXbCk+qZGkfqc57' +
    'NfDCQsH7Yy8a0UV/nB7JzUHlkKi8nJadZT0M0tyAt35LvSOmrJQ//nL3DoGp2YnzgyK8wzBER0kJF/9kXylO27naJ5ShqHH4' +
    'c3Gt9IAAnxk6gho4GJD5cZt8QcqYUTgRCzzBahHvPF9JZqWj8FTHuQF6Xm93Su+HKZrXNAyOSW2FtK4S0BELeXvzAIqNrALF' +
    'aYjm0/xNW75/eKL7KgQJTyOw4USZh1/EkINVyy+240tS6nLhk/R0FE0s4mVAYK+p1vqRXpRYNxoobbVByo2oDx7YT3DDMZ0E' +
    '6GJLLBlrG1Ts1B8ORi/tbo6XZsLfzyBZDlZ7oMLH7iEESBeqnkaLEJbJEh33SVa1xf5hIAVyUGD78fy2zFIFLW//0OlQDjbr' +
    'cFxpi8lPuiS0CW+6ErqCUQ==';
  static readonly KEY_INNER_ENCRYPT: string =
    '9fca018f72712b15e23c275ea5e06a92d8b98404cf0bf960955596ff47dd2adf8f9e0c3ca1363e8be88cb6fced211933' +
    'e5c3484c20c7bc3ae1eb8541027fef4a20b2f302d93582f7f4349fef05c16d389956ae9f2a7aea278fd5232229e38cac' +
    'a017ffbaf5138d2cadbca917b4694fb2882a64809c095387b7353608ca3a17913e5863770465986995c684ea7db01e0c' +
    '35c69fd169a8e14ec5123beb5b8dad6e1c5198f34ed1c44d5f9b15035673df5953e5e42351f58052c1483fa4cf93c646' +
    'a396081355a46d5a7e0ce30d54049802829cd78c1a77c7db8f74acb244b73c5147f161ee25bd702112cec97c339a6b33' +
    '14527d12';
  static readonly IV_INNER_ENCRYPT: string =
    'a8bb9ab895ba95363a81b1949da68184';
  static readonly KEY_OUTER_ENCRYPT: string =
    '4dca015d9f0488cdea45e890de3b9c4d16c9f82e1082e295c8312d34da7214b805bdec33d8473ab04c84a51eebee4fd5' +
    'efee21ed403a159a083dbb2854c92719d8f24dd3002ce675c4b930fd5f410ebe56d9594532f9c109b7f2dc58eebd83a8' +
    '3cc948fd3dc0b696add8b06d19efa7c8c04d17f60d144d943e21ef4add5af566ef14241de9c3bb03cf9b9d3c5d042caa' +
    '1fcdf222e02ba7cf577cc70375d0b4e7e3340278e56ddee1a180451b3a04f25fe34f0d1f05ec426b0de801e7d7382ecf' +
    '2c3ab7be923c2d5ff0c33eaa4c45c71b258045f68bd7ad0f594ff86785611f67f30da78dfa9b427f04d625a2c61e2db6' +
    '2e1fe7d4';
  static readonly IV_OUTER_ENCRYPT: string =
    '91339992399838993130933138923692';
  static readonly KEY_OUTER_DECRYPT: string =
    '72ca0163b22e2973656a67ac1ae1490a61133824a0cd235bcfcd6032dba79d3ca51b1c4d1b03068566ff084645dcc9e6' +
    'e8a28b39c71e72dec3fe4074109a84f5564d3f43f4854fb634bf633dabe218a5b73470dff70b07161b76c74d92bffa15' +
    'bcb7fa4fc448a0fe83b62c9dd97f36d1d1d7613028041bb1dd328397bbf8c8bf6f81321f5e2d4982761a375bded52a1d' +
    'e198169839fabad771bc677b57f806c1ca385f43627e9a5081c43d7c9d9fa86e7e78cc0a8050a2420a76c842abbe93eb' +
    '38f2487bdf93087cd24097a16539da2f86feb693432daf8f0618cbf97ffea3a762b7b91050f8634a8d3ceb25ea7d2b32' +
    '64a77337';
  static readonly IV_OUTER_DECRYPT: string =
    '54cc5558c551c155c4c05cc4c158ca58';
  static readonly KEY_INNER_DECRYPT: string =
    '71ca0160b689febe1c11e07bc8f8cec81decf71b6c3e0be299a35211888c2fb177958e57a6e971d0a874ecb50991786f' +
    'af3a34b178f13a668bd14b81a82d3f799f6f0c8bd002406c8b6fdd54b3bb30c0c7d27c906dba87decde28717a0874aba' +
    'cf41755646b4a2c06854615ab00ae53136cbea3302b047659e7a42f792a7369fc130d8ffdc114a7a2cf2fa669b9b3379' +
    '05ff58fe3cc40b9b1edf37ebe50d36b3416abbd32837895b8ea1f22b9eab35efd791d9153208630297b8b953a9ca3326' +
    '5854c33959979b9eb1d049326986851170f4b51d151f43a30c6298a8c03503477336b2000c49746181ca30eabded6d30' +
    '88b7f615';
  static readonly NIBBLE_ENCODE: number[] = [0, 8, 4, 12, 1, 9, 5, 13, 2, 10, 6, 14, 3, 11, 7, 15];
  static readonly NIBBLE_DECODE: number[] = [0, 4, 8, 12, 2, 6, 10, 14, 1, 5, 9, 13, 3, 7, 11, 15];
  static readonly MYSTERY_ENCODE: number[] = [4, 6, 5, 7, 12, 14, 13, 15, 0, 2, 1, 3, 8, 10, 9, 11];
}