# Публикация

Публикуй SHA, на котором прошли проверки. Push, `gh` и слияние запускай вне песочницы.

```
git push --no-follow-tags <remote> <sha>:refs/heads/<ветка>
gh pr list --head <ветка> --state all
gh pr create --draft --head <ветка> --base <default> --title "<title>" --body-file <файл>
```

На ветку один черновой PR: если открытый уже есть, следующий push обновит его. `git sp` не используй: он меняет SHA.

После любой ошибки сначала прочитай сервер: `git ls-remote <remote> refs/heads/<ветка>` и `gh pr list --head <ветка> --state all`. Нужный SHA или PR уже там — шаг выполнен. Ветки нет или она на прежнем SHA — повтори ту же команду. Там что-то другое — остановись и сообщи.

## Слияние через PR

Проект с remote вливай только через PR, после чистого ревью ровно этого SHA и зелёного CI, если в проекте есть проверки. Не сливай локально, чтобы опубликовать потом.

```
gh pr ready <номер>
gh pr merge <номер> --merge --match-head-commit <sha>
```

Конфликт решай в ветке: `git fetch <remote>`, `git merge -S <remote>/<default>`, затем заверши слияние по [commit.md](commit.md). Новый SHA заново проходит проверки и ревью по `git diff <remote>/<default>...<sha>`. Влитый SHA target становится новым `base`.

## Репозиторий без remote

После чистого ревью влей SHA в основном клоне: `git -C <repo> merge --no-ff -S -m "Merge branch '<ветка>'" <sha>`. При конфликте сделай `git merge --abort` и реши его в ветке, как выше.

## Уборка

Удаляй только своё воркдерево, в которое больше никто не пишет, когда верно всё:

- после `fetch` ветка влита: `git merge-base --is-ancestor <ветка> <remote>/<default>` (без remote — `<default>`);
- `git status --porcelain --ignored` показывает только то, что пересоздаётся сборкой. Незакоммиченная работа, локальные данные и `.env`, отличный от `.env` основного клона, останавливают уборку.

Из основного клона: `wt remove <ветка> -f -y --foreground`.
