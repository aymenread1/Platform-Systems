# ZAP by Checkmarx Scanning Report

ZAP by [Checkmarx](https://checkmarx.com/).

## Summary of Alerts

| Risk Level    | Number of Alerts |
| ------------- | ---------------- |
| High          | 0                |
| Medium        | 0                |
| Low           | 0                |
| Informational | 1                |

## Insights

| Level | Reason        | Site                  | Description                                                        | Statistic |
| ----- | ------------- | --------------------- | ------------------------------------------------------------------ | --------- |
| Low   | Warning       |                       | ZAP errors logged - see the zap.log file for details               | 2         |
| Low   | Warning       |                       | ZAP warnings logged - see the zap.log file for details             | 1         |
| Info  | Informational | http://127.0.0.1:3201 | Percentage of responses with status code 2xx                       | 60 %      |
| Info  | Informational | http://127.0.0.1:3201 | Percentage of responses with status code 4xx                       | 40 %      |
| Info  | Informational | http://127.0.0.1:3201 | Percentage of endpoints with content type application/javascript   | 16 %      |
| Info  | Informational | http://127.0.0.1:3201 | Percentage of endpoints with content type application/json         | 8 %       |
| Info  | Informational | http://127.0.0.1:3201 | Percentage of endpoints with content type application/problem+json | 16 %      |
| Info  | Informational | http://127.0.0.1:3201 | Percentage of endpoints with content type font/woff2               | 8 %       |
| Info  | Informational | http://127.0.0.1:3201 | Percentage of endpoints with content type image/svg+xml            | 8 %       |
| Info  | Informational | http://127.0.0.1:3201 | Percentage of endpoints with content type text/css                 | 8 %       |
| Info  | Informational | http://127.0.0.1:3201 | Percentage of endpoints with content type text/html                | 33 %      |
| Info  | Informational | http://127.0.0.1:3201 | Percentage of endpoints with method GET                            | 100 %     |
| Info  | Informational | http://127.0.0.1:3201 | Count of total endpoints                                           | 12        |

## Alerts

| Name                   | Risk Level    | Number of Instances |
| ---------------------- | ------------- | ------------------- |
| Modern Web Application | Informational | 2                   |

## Alert Detail

### [ Modern Web Application ](https://www.zaproxy.org/docs/alerts/10109/)

##### Informational (Medium)

### Description

The application appears to be a modern web application. If you need to explore it automatically then the Client Spider may well be more effective than the standard one.

- URL: http://127.0.0.1:3201/
  - Node Name: `http://127.0.0.1:3201/`
  - Method: `GET`
  - Parameter: ``
  - Attack: ``
  - Evidence: `<script type="module" crossorigin src="/assets/index-D-URqkAa.js"></script>`
  - Other Info: `No links have been found while there are scripts, which is an indication that this is a modern web application.`
- URL: http://127.0.0.1:3201/sign-in
  - Node Name: `http://127.0.0.1:3201/sign-in`
  - Method: `GET`
  - Parameter: ``
  - Attack: ``
  - Evidence: `<script type="module" crossorigin src="/assets/index-D-URqkAa.js"></script>`
  - Other Info: `No links have been found while there are scripts, which is an indication that this is a modern web application.`

Instances: 2

### Solution

This is an informational alert and so no changes are required.

### Reference

#### Source ID: 3
