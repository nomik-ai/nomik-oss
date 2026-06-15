-- Northwind Trading Co — database export 2026-06-01
-- schema: public

CREATE TABLE customers (id serial PRIMARY KEY, name text, email text, created_at date);
CREATE TABLE invoices (id text PRIMARY KEY, customer_id int, amount numeric, status text, due_date date);

INSERT INTO customers (id,name,email,created_at) VALUES (1,'Acme Robotics','ap@acme.io','2026-01-01');
INSERT INTO customers (id,name,email,created_at) VALUES (2,'BrightFin Capital','finance@brightfin.co','2026-02-01');
INSERT INTO customers (id,name,email,created_at) VALUES (3,'Verdant Farms Co','accounts@verdantfarms.org','2026-03-01');
INSERT INTO customers (id,name,email,created_at) VALUES (4,'Nimbus Data','billing@nimbusdata.com','2026-04-01');
INSERT INTO customers (id,name,email,created_at) VALUES (5,'Castello Moda Srl','amministrazione@castellomoda.it','2026-05-01');
INSERT INTO customers (id,name,email,created_at) VALUES (6,'Kleinwerk GmbH','rechnung@kleinwerk.de','2026-06-01');

INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2001',1,3822.00,'paid','2026-01-01');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2002',2,5108.00,'open','2026-02-02');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2003',3,4584.00,'overdue','2026-03-03');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2004',4,4153.00,'paid','2026-04-04');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2005',5,6029.00,'open','2026-05-05');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2006',6,701.00,'overdue','2026-06-06');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2007',1,7443.00,'paid','2026-01-07');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2008',2,1813.00,'open','2026-02-08');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2009',3,4782.00,'overdue','2026-03-09');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2010',4,7504.00,'paid','2026-04-10');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2011',5,1424.00,'open','2026-05-11');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2012',6,8993.00,'overdue','2026-06-12');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2013',1,2822.00,'paid','2026-01-13');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2014',2,6703.00,'open','2026-02-14');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2015',3,6951.00,'overdue','2026-03-15');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2016',4,8625.00,'paid','2026-04-16');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2017',5,6516.00,'open','2026-05-17');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2018',6,9267.00,'overdue','2026-06-18');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2019',1,7623.00,'paid','2026-01-19');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2020',2,4872.00,'open','2026-02-20');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2021',3,2908.00,'overdue','2026-03-21');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2022',4,3664.00,'paid','2026-04-22');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2023',5,3749.00,'open','2026-05-23');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2024',6,8922.00,'overdue','2026-06-24');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2025',1,2025.00,'paid','2026-01-25');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2026',2,9442.00,'open','2026-02-26');