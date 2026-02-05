# Mail Sender

Nowoczesna aplikacja do masowej wysyłki maili (Cold Mailing) z obsługą załączników, szablonów i śledzeniem historii.

## 🚀 Funkcjonalności

- **Masowa wysyłka**: Wysyłanie spersonalizowanych maili do listy odbiorców z plików `.xlsx`.
- **Obsługa załączników**: Możliwość wysyłania unikalnych załączników do każdego odbiorcy lub jednego pliku do wszystkich.
- **Edytor HTML**: Bogaty edytor tekstu (Quill.js) do tworzenia treści wiadomości.
- **Szablony**: Zapisywanie i wczytywanie szablonów wiadomości.
- **Historia i Śledzenie**: 
  - Pełna historia wysłanych kampanii.
  - Statusy wysyłki (Oczekuje, Wysłano, Błąd).
  - Podgląd treści wysłanych wiadomości.
  - Możliwość pobrania wysłanych załączników.
- **Retencja Danych**: Automatyczne usuwanie historii i plików starszych niż X dni (domyślnie 30).
- **Statystyki**: Licznik zaoszczędzonego czasu dzięki automatyzacji.

## 🛠️ Technologie

- **Backend**: Python (FastAPI), SQLAlchemy, RQ (Redis Queue).
- **Frontend**: HTML5, CSS3, Vanilla JS.
- **Baza danych**: PostgreSQL.
- **Kolejkowanie**: Redis (LIST/STREAM/ZSET).
- **Infrastruktura**: Docker & Docker Compose.

## ⚙️ Konfiguracja

Aplikacja konfigurowana jest przez plik `.env`.

Przykładowy plik `.env`:
```ini
POSTGRES_DB=mails
POSTGRES_USER=mails
POSTGRES_PASSWORD=change_me
DATABASE_URL=postgresql+psycopg2://mails:change_me@postgres:5432/mails

REDIS_URL=redis://redis:6379/0
UPLOAD_DIR=/data/uploads
DOMAIN=gmail.com

# Konfiguracja SMTP (Wysyłka maili)
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_USER=no-reply@example.com
SMTP_PASS=change_me
SMTP_FROM=no-reply@example.com
SMTP_STARTTLS=1

# Przerwa i retry
DEFAULT_DELAY_SECONDS=0
DEFAULT_DELAY_VARIANCE_SECONDS=0
MAX_RETRIES=3
RETRY_BASE_SECONDS=30
RETRY_MAX_SECONDS=300

# Limity i konserwacja
EVENT_STREAM_MAXLEN=1000
TEMP_UPLOAD_RETENTION_HOURS=24
MAX_FILENAME_LENGTH=160
WORKER_LOCK_TTL_MS=300000
SMTP_IDLE_TIMEOUT_SECONDS=300
MAX_ERROR_LENGTH=1000
GLOBAL_SEND_MIN_INTERVAL_MS=0
GLOBAL_MAX_SENDS_PER_MINUTE=0
GLOBAL_MAX_SENDS_PER_DAY=0
WORKER_MAX_CAMPAIGN_THREADS=0

# Retencja historii w dniach (domyślnie 30)
RETENTION_DAYS=30
```

## 🚀 Uruchomienie

1. Upewnij się, że masz zainstalowanego **Dockera** i **Docker Compose**.
2. Skonfiguruj plik `.env`.
3. Uruchom aplikację:

```bash
docker-compose up -d --build
```

Aplikacja będzie dostępna pod adresem: [http://localhost:8081](http://localhost:8081)

## 🧹 Czyszczenie Historii

### Automatyczne
Aplikacja automatycznie usuwa kampanie i pliki starsze niż `RETENTION_DAYS` (domyślnie 30) przy każdym uruchomieniu kontenera `api`.

### Ręczne (Natychmiastowe usunięcie wszystkiego)
Aby wyczyścić całą historię natychmiast, możesz uruchomić skrypt czyszczący z ustawionym limitem 0 dni wewnątrz kontenera API:

```bash
docker compose run --rm -e RETENTION_DAYS=0 api python -c "from main import cleanup_old_data, init_db; init_db(); cleanup_old_data()"
```
*Uwaga: Powyższa komenda bezpowrotnie usunie wszystkie kampanie i pliki.*

## 📂 Struktura Projektu

- `api/` - Backend aplikacji (FastAPI).
- `web/` - Frontend aplikacji (Serwer statyczny Nginx/Apache lub prosty serwer plików).
- `worker/` - Worker przetwarzający kolejkę wysyłki maili.
- `docker-compose.yml` - Definicja usług.
- `README.md` - Dokumentacja projektu.

---
Autor: Rafikg
