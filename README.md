<p align="center">
  <img src="./icon.png" alt="VRack2" width="140">
</p>

<h1 align="center">V R A C K 2</h1>
<p align="center"><sub>СОБЫТИЙНО-ОРИЕНТИРОВАННЫЕ СЕРВИСЫ · NODE.JS</sub></p>

<p align="center"><b>Свой код. Своё железо. Полный контроль.</b><br>
Фреймворк и экосистема для разработки, управления и мониторинга сервисов автоматизации.</p>

<p align="center">
  <a href="#возможности">Возможности</a> · <a href="#архитектура">Архитектура</a> · <a href="#установка">Установка</a> · <a href="#vrack2-и-ии">ИИ</a> · <a href="#документация">Документация</a> · <a href="#связанные-репозитории">Репозитории</a>
</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-blue" alt="Apache-2.0 licence"></a>
  <img src="https://img.shields.io/badge/Node.js-22%2B-brightgreen?logo=node.js&logoColor=white" alt="Node.js 22+">
  <a href="https://github.com/VRack2/vrack2-manager"><img src="https://img.shields.io/badge/Manager-GUI%20%2B%20API-informational" alt="VRack2 Manager"></a>
  <a href="https://github.com/VRack2/vrack2-core"><img src="https://img.shields.io/badge/Core-vrack2--core-8A2BE2" alt="VRack2 Core"></a>
</p>

**VRack2** — платформа для запуска, контроля и обслуживания сервисов автоматизации, созданных с помощью фреймворка **VRack2 Core**.

**VRack2 Core** — это фреймворк для создания событийно-ориентированных сервисов на JavaScript/TypeScript. Он задаёт правила организации кода, структуру файлов и предоставляет базовые компоненты.

## Возможности

<table>
<tr><td valign="top"><b>Автоматизация</b><br><br>
Сервисы локальной автоматизации и абстракции над физическими устройствами, моделями, данными и другими сервисами.<br><br>
Альтернатива SCADA-системам в подходящих типах проектов.</td>
<td valign="top"><b>Управление</b><br><br>
Центализованное управление сервисами: отладка, контроль, сопровождение.<br><br>
Удалённое взаимодействие и данные в реальном времени, включая веб-интерфейсы.</td>
<td valign="top"><b>Тестирование</b><br><br>
Тестирование сервисов и оборудования в режиме непрерывной работы.<br><br>
Бинарные тесты устройств и AiVerify — механический сбор доказательств здоровья сервиса.</td></tr>
</table>

- Полный контроль над инфраструктурой: **self-hosted, без привязки к поставщику**.
- Производительность, близкая к «чистому» JavaScript — оверхед платформы минимален.
- Логика не загнана в жёсткий паттерн: события и команды устройств комбинируются свободно.

## Архитектура

Логика сервиса распределена между устройствами. Каждое устройство отвечает за свой участок работы. Устройства общаются между собой посредством связей. Все устройства и связи записываются в сервис-файл.

Такой принцип позволяет изолировать логику, а взаимодействие с ней сузить до конкретных точек управления и получения данных.

**Устройство** — работяга, которое совершает полезную работу. Внутри это экземпляр класса. Оно принимает события на входы и отдаёт их с выходов. Настраивается параметрами. Хранит своё состояние и ведёт метрики.

**Сервис** — набор устройств, собранных воедино. Сервис-файл перечисляет устройства, их параметры и связи. По файлу сервис запускается. Согласно сервис-файлу можно сформировать графическое представление сервиса.

**Платформа** — окружение, которое крутит сервисы. Каждый сервис запускается отдельно и падает отдельно. Платформа поднимает упавшие, ведёт общий журнал и метрики, пускает к сервисам по API-ключам. Позволяет управлять и смотреть — через единый WebSocket API.

Платформа написана на том же Core и сама является одним из сервисов.

## VRack2 и ИИ

**ИИ может писать полноценные сервисы на VRack2.** Код устройств и сервис-файл — это работа ИИ. Разделение на области ответственности помогает человеку не терять контроль. Участок каждого устройства виден в графе и в именах, а работа устройства покрывается бинарными тестами.

**Обратная связь в онлайне.** ИИ подключается к живой платформе по API. Он смотрит журналы и метрики, видит состояние устройств и выполняет действия. Набор команд платформа отдаёт сама по запросу.

**Автоматизированная верификация.** AiVerify проверяет, как сервис работает на самом деле. Рядом с сервис-файлом лежит `.verify.json` с точками проверки: что значит «здоров» для этого сервиса. Механизм собирает доказательства из журналов и метрик, ИИ выносит вердикт по доказательствам.

## Установка

### Автоматическая — Linux / macOS

Node.js 22+, git. Установка не требует sudo; данные и сервисы живут вне кода.

```bash
curl -fsSL https://github.com/VRack2/vrack2/releases/latest/download/install.sh -o install.sh
sh install.sh
```

Скрипт проверит окружение, при отсутствии Node.js 22+ предложит её установить (nvm → NodeSource → Homebrew → tarball в `~/.local`) и выполнит установку. Флаги:

```
--dir PATH        директория установки (по умолчанию ./vrack2-service)
--version REF     тег или ветка вместо main
--auto, -y        без вопросов: значения по умолчанию, Node ставится молча
--systemd         автозапуск (Linux, sudo)
--update          обновление существующей установки
```

Подключитесь и управляйте через [VRack2 Manager](https://github.com/VRack2/vrack2-manager) — скачайте приложение со страницы релизов, подключитесь к `ws://127.0.0.1:4044` с ключом `default` (админ), затем создайте свой ключ и удалите default. Автозапуск через systemd: [Установка](./docs/Install.md).

### Ручная — Linux / macOS

Требуется Node.js 22+ (нужен глобальный `WebSocket`) и git.

```bash
git clone https://github.com/VRack2/vrack2-service.git && cd vrack2-service
npm install --omit=dev
mkdir -p devices storage structure services
git clone https://github.com/VRack2/vrack2.git devices/vrack2
(cd devices/vrack2 && npm install --omit=dev)
npm run start        # WebSocket API на ws://127.0.0.1:4044
```

Данные (`services/ storage/ structure/ journals/ keys.json`) хранятся вне кода. Обновление их не трогает. Для обновления выполните `git pull` в обоих каталогах и `npm install --omit=dev` в каждом.

## Документация

- [Введение](./docs/Introduction.md) — общее описание платформы
- [Установка](./docs/Install.md) · [Первый сервис](./docs/FirstService.md)
- [Разработка своих устройств (компонентов)](./docs/Devices.md)
- [Создание сервис-файла](./docs/ServiceFile.md)
- [Особенности программирования в VRack2](./docs/Service.md)
- [Работа с LL интерфейсами: I²C, Serial...](./docs/LLHardware.md)
- [Обработка ошибок](./docs/Errors.md) · [Системные события](./docs/SystemEvents.md)
- [API VRack2](./docs/Api.md) · [Аутентификация](./docs/Authentication.md)
- [Проверка сервиса с ИИ (AiVerify)](./ai-docs/Ai-Verify.md)

## Связанные репозитории

| Репозиторий | Для чего |
| --- | --- |
| [VRack2-Service](https://github.com/VRack2/vrack2-service) | Запуск сервисов на базе VRack2-Core |
| [VRack2-Core](https://github.com/VRack2/vrack2-core) | Фреймворк событийно-ориентированных сервисов на JavaScript/TypeScript |
| [VRack2-Remote](https://github.com/VRack2/vrack2-remote) | Библиотека для работы с VRack2 API |
| [VRack2-Manager](https://github.com/VRack2/vrack2-manager) | GUI: мониторинг, отладка, управление |
| [VRack2-Example](https://github.com/VRack2/vrack2-example) | Учебные сервисы |

## Наборы устройств

<p align="center"><img src="./docs/assets/multirack.png" alt="Наборы устройств" width="760"></p>

| Набор | Для чего |
| --- | --- |
| [vrack2-test](https://github.com/VRack2/vrack2-test) | Набор для организации бинарных тестов устройств VRack2. Обязателен к установке при работе с ИИ |
| [vrack2-basic](https://github.com/VRack2/vrack2-basic) | Базовые вспомогательные устройства: Interval, Delay, Aggregate, Mixer, Buffer и другие |
| [vrack2-system](https://github.com/VRack2/vrack2-system) | Системные функции VRack2: перехват событий сервиса, адаптаторы событий в текст и файл, отправка сообщений в Telegram |
| [vrack2-mcp](https://github.com/VRack2/vrack2-mcp) | MCP-сервер внутри платформы. Весь command API как инструменты для ИИ-агентов |
| [vrack2-net](https://github.com/VRack2/vrack2-net) | Сетевые сервисы: TCP, HTTP, WebSocket. Преобразователи Ethernet ↔ Serial/RS485/CAN |
| [vrack2-modbus](https://github.com/VRack2/vrack2-modbus) | Общий набор устройств Modbus: UniversalDI, UniversalDO, виртуальное ведомое и классы для своих устройств |
| [vrack2-modbus-rtu](https://github.com/VRack2/vrack2-modbus-rtu) | Реальные Modbus RTU приборы: CWT, Ebyte, Waveshare, GTTH01, WN90LP, SNYUXN01H |

## Лицензия

Apache-2.0 — см. [LICENSE](./LICENSE).
