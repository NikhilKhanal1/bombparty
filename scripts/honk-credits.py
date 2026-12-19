# Batch 108: builds docs/honk-sounds.json and public/credits.html from the picked
# Honk Words recordings. Usage: python3 scripts/honk-credits.py final.json docs/honk-sounds.json public/credits.html
import json, html, sys
src, docs_out, html_out = sys.argv[1:4]
d = json.load(open(src))
NAMES = {'moo':'Cow moo','oink':'Pig oink','quack':'Duck quack','woof':'Dog bark','baa':'Sheep bleat','neigh':'Horse neigh',
 'cluck':'Hen cluck','honk':'Goose honk','chirp':'Sparrow chirp','meow':'Cat meow','croak':'Frog croak','hoot':'Owl hoot',
 'buzz':'Bee buzz','hiss':'Cat hiss',
 # Batch 110: sound words and instruments
 'boing':'Boing','splash':'Splash','pop':'Pop','zap':'Zap','boom':'Explosion','gong':'Gong','thud':'Thud','drum':'Timpani',
 'bell':'Bell','horn':'Bugle','flute':'Flute','kazoo':'Kazoo','beep':'Beep','drip':'Drip','piano':'Piano','bang':'Bang',
 'ding':'Bike bell','click':'Mouse click','clang':'Pots and pans','crunch':'Crunch','pluck':'Harp',
 # Batch 112: the last three
 'crash':'Crash','whoosh':'Whoosh','roar':'Monster roar'}
LIC = {'CC BY-SA 3.0':'https://creativecommons.org/licenses/by-sa/3.0/','CC BY-SA 4.0':'https://creativecommons.org/licenses/by-sa/4.0/',
 'CC BY 3.0':'https://creativecommons.org/licenses/by/3.0/','CC BY 4.0':'https://creativecommons.org/licenses/by/4.0/','CC BY 2.5':'https://creativecommons.org/licenses/by/2.5/',
 'CC0':'https://creativecommons.org/publicdomain/zero/1.0/','Public domain':''}
AUTH_FIX = {'The original uploader was Dcrosby at English Wikipedia.':'Dcrosby (English Wikipedia)','Rabe19 (Diskussion)':'Rabe19'}
out = {}
for fam, v in d.items():
    out[fam] = {'name': NAMES[fam], 'title': v['title'].replace('File:',''), 'author': AUTH_FIX.get(v['author'], v['author']),
                'license': v['license'], 'license_url': LIC[v['license']], 'source_url': v['source_url']}
    if v.get('note'): out[fam]['edit'] = v['note'] # batch 110: how the clip was edited, when it was more than a trim
json.dump(out, open(docs_out,'w'), indent=1); open(docs_out,'a').write('\n')
e = html.escape
rows = []
for fam, v in out.items():
    if v['license'] in ('Public domain', 'CC0'): continue
    rows.append(f'''      <tr>
        <td>{e(v['name'])}{('<br><small>' + e(v['edit']) + '</small>') if v.get('edit') else ''}</td>
        <td>{e(v['author'])}</td>
        <td><a href="{e(v['license_url'])}">{e(v['license'])}</a></td>
        <td><a href="{e(v['source_url'])}">{e(v['title'])}</a></td>
      </tr>''')
page = f'''<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sound credits</title>
<style>
  :root {{ --bg: #17191d; --surface: #22242a; --border: #3e424b; --text: #e9eaee; --muted: #9aa0ab; --accent: #ff9f1c; }}
  * {{ box-sizing: border-box; }}
  body {{ margin: 0; background: var(--bg); color: var(--text); font: 15px/1.55 system-ui, -apple-system, Segoe UI, sans-serif; }}
  main {{ max-width: 860px; margin: 0 auto; padding: 32px 20px 48px; }}
  h1 {{ font-size: 22px; margin: 0 0 16px; }}
  p {{ color: var(--muted); margin: 0 0 14px; }}
  a {{ color: var(--accent); }}
  .scroll {{ overflow-x: auto; margin: 8px 0 20px; }}
  table {{ width: 100%; border-collapse: collapse; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; }}
  th, td {{ text-align: left; padding: 8px 12px; border-bottom: 1px solid var(--border); vertical-align: top; }}
  th {{ color: var(--muted); font-weight: 600; font-size: 13px; }}
  tr:last-child td {{ border-bottom: none; }}
  td a {{ word-break: break-word; }}
  td small {{ color: var(--muted); font-size: 13px; }}
</style>
</head>
<body>
<main>
  <h1>Sound credits</h1>
  <p>Some word sounds in the game are recordings shared under Creative Commons licences. They are trimmed and level-matched for the game, and the edited clips are shared under the same licences.</p>
  <div class="scroll">
    <table>
      <thead><tr><th>Sound</th><th>Author</th><th>Licence</th><th>Source</th></tr></thead>
      <tbody>
{chr(10).join(rows)}
      </tbody>
    </table>
  </div>
  <p>The other word sounds are public domain or CC0 recordings from <a href="https://commons.wikimedia.org/">Wikimedia Commons</a>, and the zap, thud, beep and drip sounds are from the Digital Audio, Impact Sounds and Interface Sounds packs by <a href="https://kenney.nl/assets">Kenney</a> (<a href="https://creativecommons.org/publicdomain/zero/1.0/">CC0</a>). The crash, whoosh and roar sounds are CC0 clips from <a href="https://opengameart.org/">OpenGameArt</a>: <a href="https://opengameart.org/content/75-cc0-breaking-falling-hit-sfx">75 CC0 breaking/falling/hit sfx</a> by rubberduck, <a href="https://opengameart.org/content/swishes-sound-pack">Swishes Sound Pack</a> by artisticdude and <a href="https://opengameart.org/content/monster-sound-effects-2">Monster Sound Effects 2</a> by Ogrebane.</p>
  <p>Interface sounds (button press, word accepted, word rejected) are from the Interface Sounds pack by <a href="https://kenney.nl/assets/interface-sounds">Kenney</a> (<a href="https://creativecommons.org/publicdomain/zero/1.0/">CC0</a>).</p>
  <p><a href="/">Back to the game</a></p>
</main>
</body>
</html>
'''
open(html_out,'w').write(page)
