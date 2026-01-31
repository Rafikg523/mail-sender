# Grzelu Sender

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
- **Kolejkowanie**: Redis.
- **Infrastruktura**: Docker & Docker Compose.

## ⚙️ Konfiguracja

Aplikacja konfigurowana jest przez plik `.env`.

Przykładowy plik `.env`:
```ini
POSTGRES_DB=mails
POSTGRES_USER=mails
POSTGRES_PASSWORD=mails_pass
DATABASE_URL=postgresql+psycopg2://mails:mails_pass@postgres:5432/mails

REDIS_URL=redis://redis:6379/0
UPLOAD_DIR=/data/uploads
DOMAIN=gmail.com

# Konfiguracja SMTP (Wysyłka maili)
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_USER=twoj_email@gmail.com
SMTP_PASS=twoje_haslo_aplikacji
SMTP_FROM=twoj_email@gmail.com
SMTP_STARTTLS=1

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
