# Mail Sender

Aplikacja webowa do planowania i obsługi kampanii e-mail z kolejką wysyłki, załącznikami, historią oraz statusem przetwarzania wiadomości.

> Używaj projektu wyłącznie do legalnej komunikacji e-mail. Przed wysyłką upewnij się, że masz odpowiednią podstawę prawną, zgody odbiorców oraz przestrzegasz limitów i regulaminu dostawcy SMTP.

## Funkcje

- Tworzenie kampanii e-mail z poziomu przeglądarki.
- Personalizacja adresów i tematów na podstawie danych odbiorców.
- Obsługa załączników, w tym osobnych plików dla różnych odbiorców.
- Kolejkowanie wysyłki przez Redis i worker Pythona.
- Planowanie kampanii na późniejszy termin.
- Pauzowanie, wznawianie i usuwanie kampanii.
- Historia wysyłek, statusy wiadomości i podgląd szczegółów.
- Retencja danych oraz czyszczenie starych kampanii i plików.
- Weryfikacja oraz zapamiętywanie adresów e-mail używanych w kampaniach.

## Technologie

- Backend: Python, FastAPI, SQLAlchemy.
- Worker i scheduler: Python, Redis.
- Frontend: HTML, CSS, Vanilla JavaScript, TinyMCE/Quill.
- Baza danych: PostgreSQL.
- Infrastruktura: Docker, Docker Compose, Nginx.

## Wymagania

- Docker
- Docker Compose
- Konto SMTP lub testowy serwer SMTP

## Konfiguracja

Skopiuj przykładową konfigurację i uzupełnij własne wartości:

```bash
cp .env.example .env
```

Najważniejsze zmienne:

| Zmienna | Opis |
| --- | --- |
| `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD` | Dane bazy PostgreSQL. |
| `DATABASE_URL` | Połączenie SQLAlchemy do PostgreSQL. |
| `REDIS_URL` | Połączenie z Redisem. |
| `UPLOAD_DIR` | Katalog na przesłane pliki wewnątrz kontenerów. |
| `DOMAIN` | Domyślna domena używana przy generowaniu adresów e-mail. |
| `CORS_ALLOW_ORIGINS` | Dozwolone originy CORS, oddzielone przecinkami. Lokalnie może zostać `*`. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | Konfiguracja serwera SMTP. |
| `SMTP_DISABLED` | Ustaw `1`, aby uruchomić aplikację bez realnej wysyłki maili. |
| `GLOBAL_MAX_SENDS_PER_MINUTE`, `GLOBAL_MAX_SENDS_PER_DAY` | Globalne limity wysyłki. |
| `RETENTION_DAYS` | Liczba dni przechowywania historii i plików. |

Przy pierwszym uruchomieniu publicznej kopii zostaw `SMTP_DISABLED=1`, dopóki nie sprawdzisz konfiguracji i limitów.

## Uruchomienie

```bash
docker compose up -d --build
```

Jeśli chcesz sprawdzić konfigurację Compose na innym pliku niż `.env`, ustaw:

```bash
APP_ENV_FILE=.env.example docker compose --env-file .env.example config
```

Po starcie usługi będą dostępne pod adresami:

- Frontend: <http://localhost:8081>
- API: <http://localhost:8080>
- Healthcheck API: <http://localhost:8080/health>

Logi możesz podejrzeć komendą:

```bash
docker compose logs -f
```

Zatrzymanie aplikacji:

```bash
docker compose down
```

Zatrzymanie aplikacji razem z usunięciem wolumenów PostgreSQL, Redis i uploadów:

```bash
docker compose down -v
```

## Dane wejściowe

Projekt zawiera przykładowy plik `web/recipients.csv` z testowymi adresami. W realnym użyciu przygotuj własny plik z odbiorcami i sprawdź go przed wysyłką kampanii.

## Czyszczenie historii

Aplikacja usuwa kampanie i pliki starsze niż `RETENTION_DAYS` podczas startu kontenera `api`.

Aby natychmiast usunąć całą historię, uruchom:

```bash
docker compose run --rm -e RETENTION_DAYS=0 api python -c "from main import cleanup_old_data, init_db; init_db(); cleanup_old_data()"
```

Ta operacja usuwa dane bezpowrotnie.

## Bezpieczeństwo przed publikacją

- Nie commituj pliku `.env`, haseł SMTP, tokenów ani prawdziwych list odbiorców.
- Przed publicznym wdrożeniem ogranicz `CORS_ALLOW_ORIGINS` do konkretnych domen.
- Ustaw limity wysyłki, aby nie przekroczyć ograniczeń dostawcy SMTP.
- Nie publikuj prawdziwych stopk, danych firmowych ani numerów telefonów w szablonach.
- Sprawdź zgodność wysyłki z RODO, CAN-SPAM, ePrivacy i regulaminem dostawcy poczty.

## Struktura projektu

```text
api/      Backend FastAPI.
shared/   Wspólne helpery Pythona.
web/      Frontend statyczny serwowany przez Nginx.
worker/   Worker wysyłkowy i scheduler kampanii.
```

## Licencja

Projekt jest udostępniany na licencji MIT. Szczegóły znajdują się w pliku `LICENSE`.
